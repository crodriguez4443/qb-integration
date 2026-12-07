#!/usr/bin/env node
/**
 * SOAP server for the QuickBooks Web Connector (QBWC). Runs locally,
 * alongside QuickBooks Desktop and QBWC itself - see ../../SETUP.md for the
 * one-time registration steps (connector.qwc, Apps Script Web App URL).
 *
 * Session flow QBWC drives: authenticate -> sendRequestXML (repeated) ->
 * receiveResponseXML (repeated) -> closeConnection. Method contract verified
 * against Intuit's QBWebConnectorSvc WSDL and the QBWC Programmer's Guide.
 *
 * AppURL only ever needs to be http://localhost:PORT/... - QBWC and this
 * server run on the same Windows machine (QBWC drives QuickBooks Desktop
 * over local COM automation), so nothing here is reachable from outside
 * that machine. The only outbound call this process makes is the final
 * HTTPS POST to the Apps Script Web App.
 *
 * Config via environment variables (no config file):
 *   APPS_SCRIPT_URL   - the deployed Web App's /exec URL (required)
 *   QBD_PUSH_SECRET   - must match QBD_PUSH_SECRET in Save Credentials (required)
 *   QBWC_PORT         - local port to listen on (default 8090)
 *   YEARS_BACK        - how many whole calendar years of TimeTracking to pull
 *                       (default 5). The floor is 1 January of (this year -
 *                       YEARS_BACK): run in 2026 with the default, that is
 *                       2021-01-01. Nothing normally needs to set this - it is
 *                       an env var only so the window can be widened for a
 *                       one-off backfill. Keep it equal to GRID_YEARS - 1 in
 *                       Code1.6.gs (currently 6, so 5, matching this default):
 *                       the month grid only displays/totals that many years
 *                       back FROM THE SHEET'S OWN A1 (the reporting year,
 *                       hand-edited), not from today - unlike this agent's
 *                       floor, which moves on its own every January. If A1
 *                       ever drifts behind the real year, the two floors
 *                       drift apart even with the numbers matching here.
 *                       Anything wider than the grid lands as "unplaced"
 *                       hours in the Refresh Hours alert instead of on the
 *                       sheet. GRID_YEARS was raised to 6 alongside this
 *                       default, and the live "test_current" sheet's header
 *                       formulas and post-grid columns have been widened to
 *                       match. The task report can show time before the grid.
 *   QBXML_VERSION     - qbXML schema version to request (default "13.0";
 *                       first real run may need to bump this to match the
 *                       installed QuickBooks Desktop/QBWC version)
 *
 * v1.2 - the qbXML side of this has been verified working end to end (QWCLog
 * shows all four steps returning hresult="" and progress 25/50/75/100). The
 * failure this version exists to catch is the *next* link: the HTTPS POST to
 * Apps Script. That POST can fail while still returning HTTP 200, so status
 * alone is not a success signal - see pushToAppsScript_.
 *
 * v1.3 - renamed from server1.2.js; the code is unchanged from v1.2. The
 * launcher and the docs in this folder were updated to match the new name.
 *
 * v1.4 - Customer pull now includes inactive customers. Also pulls every Invoice and CreditMemo (all dates, not bounded by
 * YEARS_BACK) and pushes them as "invoices", for column BX on the Sheet:
 * dollars actually billed to each project in prior years. Needs Code1.6.gs
 * v3.1+ deployed; an older doPost ignores the extra key. File name kept as
 * server1.3.js so the launcher needs no change.
 *
 * v1.5 - Paged job, time, billing, and purchase queries. Apps Script v3.7
 * acknowledges direct-cost rows with the completed push.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { XMLParser } = require('fast-xml-parser');

const AGENT_VERSION = '1.5';
const PORT = Number(process.env.QBWC_PORT || 8090);
const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL;
const PUSH_SECRET = process.env.QBD_PUSH_SECRET;
const YEARS_BACK = Number(process.env.YEARS_BACK || 5);
const QBXML_VERSION = process.env.QBXML_VERSION || '13.0';

if (!APPS_SCRIPT_URL || !PUSH_SECRET) {
  console.error('Set APPS_SCRIPT_URL and QBD_PUSH_SECRET environment variables first.');
  console.error('Example:');
  console.error('  APPS_SCRIPT_URL=https://script.google.com/macros/s/AKfycbzjYKhai8yyCYq8JbNPGS_crPqXvvbqJGewm-SKxPRehiWt_qtmrG1vDcaUJt9oyab4ww/exec QBD_PUSH_SECRET=abc123 node server.js');
  process.exit(1);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

/**
 * Prints an unmissable block. The whole reason v1.2 exists is that the v1.1
 * failure ("Apps Script responded: 200 <!DOCTYPE html>...") looked, at a
 * glance in a scrolling console, exactly like a success line. Anything that
 * means "your data did not land in the Sheet" gets printed through here.
 */
function banner_(title, lines) {
  const bar = '='.repeat(76);
  console.log('\n' + bar + '\n  ' + title + '\n' + bar);
  lines.forEach(function (l) { console.log('  ' + l); });
  console.log(bar + '\n');
}

// ---------------------------------------------------------------------------
// qbXML request builders
// ---------------------------------------------------------------------------

function fromDate_() {
  // First day of the calendar year YEARS_BACK years ago - run in 2026 with the
  // default 5, this is "2021-01-01". Anchoring to a year boundary rather than a
  // rolling month count means the agent always pulls whole calendar years, so
  // the Sheet can always show a complete oldest year, and the floor only steps
  // (forward one year) each January instead of drifting every month. Built as a
  // string, not via Date formatting: a TxnDate is a plain calendar date and a
  // locally-built Date turned into a UTC string can slip across a boundary.
  const year = new Date().getFullYear() - YEARS_BACK;
  return year + '-01-01';
}

function qbxmlEnvelope_(body) {
  return '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<?qbxml version="' + QBXML_VERSION + '"?>\n' +
    '<QBXML><QBXMLMsgsRq onError="continueOnError">' + body + '</QBXMLMsgsRq></QBXML>';
}

const DIRECT_COST_STEPS = ['Bill', 'VendorCredit', 'Check', 'CreditCardCharge', 'CreditCardCredit'];
// Resolve inactive people before their historical time. Bills are counted when
// incurred. BillPayment queries would count the same costs again.
const REQUEST_STEPS = ['Customer', 'Employee', 'Vendor', 'Account', 'TimeTracking', 'Invoice', 'CreditMemo',
  ...DIRECT_COST_STEPS];
const INVOICE_STEPS = ['Invoice', 'CreditMemo'];
const INVOICE_FIELDS = ['TxnID', 'TxnDate', 'RefNumber', 'CustomerRef', 'Subtotal'];
const CUSTOMER_FIELDS = ['ListID', 'Name', 'FullName', 'ParentRef', 'JobStartDate', 'DataExtRet'];
const NON_ITERATED_STEPS = ['Employee', 'Account'];
const NON_COST_ACCOUNTS = new Set(['AccountsPayable', 'AccountsReceivable', 'Bank',
  'CreditCard', 'Equity', 'Income', 'OtherIncome', 'NonPosting',
  'LongTermLiability', 'OtherCurrentLiability']);

function buildRequest_(step, session) {
  const tag = step + 'QueryRq';
  const requestId = REQUEST_STEPS.indexOf(step) + 1;
  const iteratorId = session.iteratorId;
  const iterator = NON_ITERATED_STEPS.includes(step) ? '' : iteratorId
    ? ' iterator="Continue" iteratorID="' + xmlEscape_(iteratorId) + '"'
    : ' iterator="Start"';
  const listQuery = ['Customer', 'Employee', 'Vendor', 'Account'].includes(step);
  const directCost = DIRECT_COST_STEPS.includes(step);
  const fields = step === 'Customer' ? CUSTOMER_FIELDS
    : step === 'Account' ? ['ListID', 'FullName', 'AccountType'] : listQuery ? ['ListID', 'Name']
    : INVOICE_STEPS.includes(step) ? INVOICE_FIELDS : [];
  let query = '<MaxReturned>' + (directCost ? 500 : 2000) + '</MaxReturned>';
  if (!iteratorId && listQuery) query += '<ActiveStatus>All</ActiveStatus>';
  if (!iteratorId && step === 'TimeTracking') {
    query += '<TxnDateRangeFilter><FromTxnDate>' + session.timeFrom +
      '</FromTxnDate></TxnDateRangeFilter>';
  }
  if (directCost) query += '<IncludeLineItems>true</IncludeLineItems>';
  query += fields.map(e => '<IncludeRetElement>' + e + '</IncludeRetElement>').join('');
  if (step === 'Customer') query += '<OwnerID>0</OwnerID>';
  return qbxmlEnvelope_('<' + tag + ' requestID="' + requestId + '"' + iterator + '>' +
    query + '</' + tag + '>');
}

// ---------------------------------------------------------------------------
// qbXML response parsing -> the same shapes Code.gs's qbdRead_ expects
// ---------------------------------------------------------------------------

const qbxmlParser = new XMLParser({
  ignoreAttributes: false, parseTagValue: false, trimValues: true
});

function asArray_(v) {
  return v == null ? [] : (Array.isArray(v) ? v : [v]);
}

// qbXML Duration is an ISO-8601-ish duration, e.g. "PT8H0M0S" or "PT2H30M".
function parseDuration_(d) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(d || ''));
  if (!m) return { hours: 0, minutes: 0 };
  const hours = Number(m[1] || 0);
  const minutes = Number(m[2] || 0) + Number(m[3] || 0) / 60;
  return { hours: hours, minutes: minutes };
}

function refId_(ref) {
  return String(ref && ref.ListID || '');
}

function refName_(ref) {
  return String(ref && ref.FullName || '');
}

function customNumber_(record, field) {
  const wanted = field.toLowerCase();
  const entry = asArray_(record.DataExtRet).find(e =>
    String(e.DataExtName || '').trim().toLowerCase() === wanted);
  return String(entry && entry.DataExtValue || '');
}

function parseDirectCosts_(step, record, session) {
  const payee = record.VendorRef || record.PayeeEntityRef;
  const apName = refName_(record.APAccountRef);
  const payeeName = refName_(payee);
  const isPayable = step === 'Bill' || step === 'VendorCredit';
  const isReimbursement = /reimburs/i.test(apName);
  const sign = (step === 'VendorCredit' || step === 'CreditCardCredit') ? -1 : 1;
  const lines = asArray_(record.ExpenseLineRet).concat(asArray_(record.ItemLineRet),
    asArray_(record.ItemGroupLineRet).flatMap(group => asArray_(group.ItemLineRet)));
  lines.forEach(function (line) {
    const amount = Number(line.Amount);
    if (line.Amount == null || !Number.isFinite(amount)) return;
    const customer = line.CustomerRef;
    const accountType = session.accountTypes.get(refId_(line.AccountRef)) ||
      session.accountTypes.get(refName_(line.AccountRef).toLowerCase());
    if (NON_COST_ACCOUNTS.has(accountType)) return;
    if (!refId_(customer) && !refName_(customer) &&
        !isPayable && !/\beconolite\b/i.test(payeeName)) return;
    const id = step + ':' + record.TxnID + ':' + line.TxnLineID;
    if (!record.TxnID || !line.TxnLineID) throw new Error(step + ' line is missing a transaction ID');
    session.directCosts.set(id, {
      Id: id, Type: step, TxnId: record.TxnID, LineId: line.TxnLineID,
      TxnDate: record.TxnDate || '', RefNumber: record.RefNumber || '',
      CustomerId: refId_(customer), CustomerName: refName_(customer),
      Payee: payeeName, PayeeId: refId_(payee),
      APAccount: apName, APAccountId: refId_(record.APAccountRef),
      ExpenseAccount: refName_(line.AccountRef), ExpenseAccountId: refId_(line.AccountRef),
      Item: refName_(line.ItemRef), ItemId: refId_(line.ItemRef),
      BillableStatus: line.BillableStatus || '',
      Category: isReimbursement ? 'Employee reimbursement' : isPayable ? 'Vendor payable' : 'Direct purchase',
      Amount: sign * amount, Currency: refName_(record.CurrencyRef),
      ExchangeRate: record.ExchangeRate == null ? null : Number(record.ExchangeRate)
    });
  });
}

function parseResponse_(step, xml, session) {
  const doc = qbxmlParser.parse(xml);
  const msgsRs = doc && doc.QBXML && doc.QBXML.QBXMLMsgsRs;
  const rs = msgsRs && msgsRs[step + 'QueryRs'];
  const status = rs && rs['@_statusCode'];
  if (status !== '0' && status !== '1') {
    throw new Error(step + ' query failed: ' + (rs
      ? status + ' ' + (rs['@_statusMessage'] || '') : 'missing qbXML response'));
  }
  const rets = asArray_(rs[step + 'Ret']);
  const remaining = rs['@_iteratorRemainingCount'];
  if (!NON_ITERATED_STEPS.includes(step)) {
    const count = Number(remaining);
    if ((remaining == null && (session.iteratorId || rets.length)) ||
        (remaining != null && (!Number.isSafeInteger(count) || count < 0 ||
        (count > 0 && (!rs['@_iteratorID'] || !rets.length))))) {
      throw new Error(step + ' query returned invalid iterator state');
    }
    session.iteratorId = count > 0 ? rs['@_iteratorID'] : '';
  } else if (rets.length >= 2000) {
    throw new Error(step + ' query reached its row limit');
  }
  log(step + ': ' + rets.length + ' records' + (remaining == null ? '' : ', ' + remaining + ' remaining'));

  if (step === 'Customer') {
    rets.forEach(function (c) {
      session.customers.push({
        Id: String(c.ListID || ''),
        DisplayName: String(c.Name || ''),
        FullyQualifiedName: String(c.FullName || c.Name || ''),
        ParentId: refId_(c.ParentRef), ParentName: refName_(c.ParentRef),
        JobStartDate: c.JobStartDate || '',
        JobNumber: customNumber_(c, 'Job Number'),
        TaskNumber: customNumber_(c, 'Task Number')
      });
    });
  } else if (step === 'Employee' || step === 'Vendor') {
    rets.forEach(function (p) {
      const id = String(p.ListID || '');
      session.people.push({ Id: id, DisplayName: String(p.Name || ''), Type: step });
      if (id) session.listIdToType.set(id,
        session.listIdToType.has(id) && session.listIdToType.get(id) !== step ? '' : step);
    });
  } else if (step === 'Account') {
    rets.forEach(function (a) {
      if (a.ListID) session.accountTypes.set(a.ListID, a.AccountType);
      if (a.FullName) session.accountTypes.set(a.FullName.toLowerCase(), a.AccountType);
    });
  } else if (step === 'TimeTracking') {
    rets.forEach(function (t) {
      const entityListId = refId_(t.EntityRef);
      // Cross-reference against the Employee/Vendor lists pulled earlier in
      // this same session - never guess. If the ListID matches neither (e.g.
      // an "Other Name" list entry, not supported yet), leave PersonType
      // blank so Code.gs's entryPerson_ reports the row as unresolved rather
      // than silently attributing the hours to the wrong person.
      const personType = session.listIdToType.get(entityListId) || '';
      const dur = parseDuration_(t.Duration);
      session.timeEntries.push({
        Id: String(t.TxnID),
        TxnDate: String(t.TxnDate || ''),
        PersonType: personType,
        PersonId: entityListId,
        PersonName: refName_(t.EntityRef),
        CustomerId: refId_(t.CustomerRef),
        CustomerName: refName_(t.CustomerRef),
        ServiceItemId: refId_(t.ItemServiceRef),
        ServiceItem: refName_(t.ItemServiceRef),
        QuickBooksTimeRate: t.Rate == null ? null : Number(t.Rate),
        Hours: dur.hours,
        Minutes: dur.minutes,
        BillableStatus: String(t.BillableStatus || ''),
        Description: String(t.Notes || '')
      });
    });
  } else if (INVOICE_STEPS.includes(step)) {
    // Subtotal is the amount billed before sales tax. A credit memo is pushed
    // negative so the Sheet can simply sum the Amount column to net billed.
    const sign = step === 'CreditMemo' ? -1 : 1;
    rets.forEach(function (v) {
      session.invoices.push({
        Id: String(v.TxnID),
        Type: step,
        TxnDate: String(v.TxnDate || ''),
        RefNumber: String(v.RefNumber || ''),
        CustomerId: refId_(v.CustomerRef),
        CustomerName: refName_(v.CustomerRef),
        Amount: sign * (Number(v.Subtotal) || 0)
      });
    });
  } else if (DIRECT_COST_STEPS.includes(step)) {
    rets.forEach(record => parseDirectCosts_(step, record, session));
  }
}

// ---------------------------------------------------------------------------
// Pushing the finished session to the Apps Script Web App
// ---------------------------------------------------------------------------

// QBWC closes its connection before Apps Script may finish writing the data.
// Track the pending acknowledgement until the HTTPS response arrives.
let lastPushResult = 'none yet in this agent run';

/**
 * Classifies what came back from the Apps Script Web App.
 *
 * The trap this exists for: a broken deployment answers with HTTP 200 and an
 * HTML error page ("Script function not found: doPost"), so status code alone
 * cannot distinguish success from total failure. Only the body can. Three
 * distinct failures all present as 200:
 *   - HTML error page   -> the deployed version has no doPost (redeploy needed)
 *   - HTML login page   -> deployment access is not "Anyone"
 *   - JSON success:false -> doPost ran and rejected the push (e.g. bad secret)
 */
function classifyAppsScriptReply_(status, contentType, text) {
  const looksHtml = /^\s*</.test(text) || contentType.includes('text/html');

  // Checked first: a 401/403 is refused by Google's front door before any
  // script runs, and the body is often empty or an HTML shell, so none of the
  // content-based checks below would say anything useful about it.
  if (status === 401 || status === 403) {
    return {
      ok: false,
      short: 'FAILED - HTTP ' + status + ', deployment is not open to "Anyone"',
      title: 'PUSH REJECTED BY GOOGLE - HTTP ' + status + ' (the script never ran)',
      lines: [
        'Google demanded credentials this agent does not have and cannot get.',
        'It runs unattended with no signed-in Google session, so any access',
        'setting narrower than "Anyone" blocks it permanently.',
        '',
        'The URL opening fine in YOUR browser proves nothing here - the browser',
        'sends your signed-in session; this process cannot.',
        '',
        'Fix: Apps Script > Deploy > Manage deployments > (pencil) >',
        '     Who has access: "Anyone"   <- not "Anyone with a Google Account",',
        '     and not "Anyone within <your domain>".',
        '     Execute as: "Me".',
        '',
        'Then re-copy the /exec URL. When access is "Anyone", the URL has NO',
        '"/a/macros/<domain>/" segment in it - it is a plain',
        'https://script.google.com/macros/s/<ID>/exec. A URL containing',
        '/a/macros/ is domain-restricted by definition.',
        '',
        'The shared secret is what protects this endpoint - see SETUP.md Step 2.'
      ]
    };
  }

  if (looksHtml && /Script function not found:\s*doPost/i.test(text)) {
    return {
      ok: false,
      short: 'FAILED - deployed script has no doPost (redeploy needed)',
      title: 'PUSH FAILED - the deployed Apps Script has no doPost()',
      lines: [
        'Apps Script returned HTTP 200 with its own error page:',
        '  "Script function not found: doPost"',
        '',
        'Your data reached Google and was thrown away. Apps Script Web App',
        'deployments are pinned to a saved VERSION - editing the code and',
        'pressing Ctrl+S does not change what the /exec URL runs.',
        '',
        'Fix: Apps Script editor > Deploy > Manage deployments > pencil icon on',
        'the existing deployment > Version: "New version" > Deploy. Use Edit,',
        'NOT "New deployment" - a new deployment mints a different /exec URL',
        'and you would have to update APPS_SCRIPT_URL too.',
        '',
        'Verify before re-running: open the /exec URL in a browser. Code1.2.gs',
        'adds a doGet that returns its version as JSON. If you still see',
        '"Script function not found: doGet", the redeploy did not take.'
      ]
    };
  }

  if (looksHtml && /(accounts\.google\.com|ServiceLogin|Sign in)/i.test(text)) {
    return {
      ok: false,
      short: 'FAILED - Google demanded a login (deployment access too narrow)',
      title: 'PUSH FAILED - the Web App is not reachable without a Google login',
      lines: [
        'Google served a sign-in page instead of running the script, so the',
        'push was never seen by doPost().',
        '',
        'Fix: Deploy > Manage deployments > Edit > Who has access: "Anyone"',
        '(and Execute as: "Me"). The shared secret is what protects this URL,',
        'not the access setting - see SETUP.md Step 2.'
      ]
    };
  }

  if (looksHtml) {
    return {
      ok: false,
      short: 'FAILED - Apps Script returned an HTML page, not JSON',
      title: 'PUSH FAILED - HTML page returned instead of JSON',
      lines: [
        'HTTP ' + status + ', content-type: ' + (contentType || '(none)'),
        'Apps Script served a web page rather than running doPost(). First 500',
        'characters of what came back:',
        '',
        text.slice(0, 500)
      ]
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      short: 'FAILED - reply was not JSON (HTTP ' + status + ')',
      title: 'PUSH FAILED - could not parse the reply as JSON',
      lines: [
        'HTTP ' + status + ', content-type: ' + (contentType || '(none)'),
        'JSON.parse said: ' + err.message,
        '',
        text.slice(0, 500)
      ]
    };
  }

  if (parsed && parsed.success === true) {
    if (!Number.isInteger(parsed.directCosts)) {
      return {
        ok: false,
        short: 'FAILED - deployed script did not acknowledge direct costs',
        title: 'DIRECT COSTS NOT ACCEPTED BY APPS SCRIPT',
        lines: ['Deploy the updated Code1.6.gs as a new version of the existing Web App, then sync again.']
      };
    }
    return {
      ok: true,
      short: 'OK - ' + parsed.timeEntries + ' time entries, ' + parsed.invoices +
        ' invoices written to "' +
        parsed.spreadsheet + '"' + (parsed.scriptVersion ? ' (Code v' + parsed.scriptVersion + ')' : ''),
      parsed: parsed
    };
  }

  // doPost ran and refused the push. Code1.1+ puts the reason in .message.
  return {
    ok: false,
    short: 'FAILED - ' + ((parsed && parsed.message) || 'doPost reported success:false'),
    title: 'PUSH REJECTED by doPost()',
    lines: [
      'The script DID run - which rules out any deployment, URL, or access',
      'problem - and then refused the push:',
      '',
      '  ' + ((parsed && parsed.message) || JSON.stringify(parsed)),
      '',
      'A secret mismatch is the usual cause: the QBD_PUSH_SECRET environment',
      'variable must match QuickBooks > Setup > Save Credentials exactly.'
    ]
  };
}

async function pushToAppsScript_(session) {
  const body = JSON.stringify({
    secret: PUSH_SECRET,
    customers: session.customers,
    people: session.people,
    timeEntries: session.timeEntries,
    invoices: session.invoices,
    directCosts: Array.from(session.directCosts.values()),
    timeFrom: session.timeFrom,
    snapshotVersion: 2
  });
  const mb = (Buffer.byteLength(body, 'utf8') / 1048576).toFixed(2);
  log('Pushing', session.customers.length, 'customers,', session.people.length,
    'people,', session.timeEntries.length, 'time entries,', session.invoices.length,
    'invoices/credit memos,', session.directCosts.size,
    'direct cost lines to Apps Script (' + mb + ' MB JSON)...');

  let res;
  let text;
  try {
    res = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body
    });
    text = await res.text();
  } catch (err) {
    lastPushResult = 'FAILED - could not reach Apps Script: ' + err.message;
    banner_('PUSH FAILED - the HTTPS request never completed', [
      err.message,
      '',
      'Nothing was written to the Sheet. Check APPS_SCRIPT_URL and this',
      "machine's internet access."
    ]);
    return;
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const verdict = classifyAppsScriptReply_(res.status, contentType, text);

  if (verdict.ok) {
    lastPushResult = verdict.short;
    log('Apps Script responded:', res.status, text);
    log('PUSH OK -', verdict.short);
    return;
  }

  lastPushResult = verdict.short;
  log('Apps Script responded:', res.status, contentType);
  banner_(verdict.title, verdict.lines);
}

// ---------------------------------------------------------------------------
// SOAP envelope handling
// ---------------------------------------------------------------------------

const soapParser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, trimValues: true });

function extractMethodAndParams_(bodyText) {
  const doc = soapParser.parse(bodyText);
  const body = doc.Envelope && doc.Envelope.Body;
  if (!body) throw new Error('SOAP request has no Envelope/Body');
  const method = Object.keys(body)[0];
  const raw = body[method];
  const params = {};
  if (raw && typeof raw === 'object') {
    if ('ticket' in raw) params.ticket = String(raw.ticket);
    if ('strUserName' in raw) params.userName = String(raw.strUserName);
    if ('strPassword' in raw) params.password = String(raw.strPassword);
    if ('response' in raw) params.response = String(raw.response);
    if ('hresult' in raw) params.hresult = String(raw.hresult || '');
    if ('message' in raw) params.message = String(raw.message || '');
  }
  return { method: method, params: params };
}

function xmlEscape_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function soapEnvelope_(bodyXml) {
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xmlns:xsd="http://www.w3.org/2001/XMLSchema" ' +
    'xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
    '<soap:Body>' + bodyXml + '</soap:Body></soap:Envelope>';
}

function simpleResult_(method, value) {
  return soapEnvelope_(
    '<' + method + 'Response xmlns="http://developer.intuit.com/">' +
    '<' + method + 'Result>' + xmlEscape_(value) + '</' + method + 'Result>' +
    '</' + method + 'Response>');
}

function arrayResult_(method, values) {
  const items = values.map(function (v) { return '<string>' + xmlEscape_(v) + '</string>'; }).join('');
  return soapEnvelope_(
    '<' + method + 'Response xmlns="http://developer.intuit.com/">' +
    '<' + method + 'Result>' + items + '</' + method + 'Result>' +
    '</' + method + 'Response>');
}

// ---------------------------------------------------------------------------
// Session state and the 8 methods QBWC expects
// ---------------------------------------------------------------------------

const sessions = new Map();

function newSession_() {
  return {
    step: 0,
    iteratorId: '',
    timeFrom: fromDate_(),
    error: '',
    customers: [],
    people: [],
    timeEntries: [],
    invoices: [],
    directCosts: new Map(),
    accountTypes: new Map(),
    listIdToType: new Map()
  };
}

function handleMethod_(method, params) {
  if (method === 'serverVersion') return simpleResult_(method, AGENT_VERSION);
  if (method === 'clientVersion') return simpleResult_(method, ''); // '' = no warning, proceed

  if (method === 'authenticate') {
    const ticket = crypto.randomUUID();
    sessions.set(ticket, newSession_());
    log('authenticate: new session', ticket, 'user=', params.userName);
    // Second element '' tells QBWC to use whichever company file is already
    // open in QuickBooks Desktop, rather than pointing at a specific path.
    return arrayResult_(method, [ticket, '']);
  }

  if (method === 'sendRequestXML') {
    const session = sessions.get(params.ticket);
    if (!session || session.error || session.step >= REQUEST_STEPS.length) return simpleResult_(method, '');
    const step = REQUEST_STEPS[session.step];
    const req = buildRequest_(step, session);
    log('sendRequestXML: step=' + step, session.iteratorId ? '(continued)' : '(start)');
    return simpleResult_(method, req);
  }

  if (method === 'receiveResponseXML') {
    const session = sessions.get(params.ticket);
    if (!session || session.step >= REQUEST_STEPS.length) return simpleResult_(method, '100');
    if (session.error) return simpleResult_(method, '-1');
    const step = REQUEST_STEPS[session.step];
    try {
      if (params.hresult && Number(params.hresult) !== 0) {
        throw new Error(step + ' query failed: ' + params.hresult + ' ' + (params.message || ''));
      }
      parseResponse_(step, params.response, session);
    } catch (err) {
      session.error = err.message;
      lastPushResult = 'FAILED - ' + session.error;
      banner_('PULL FAILED', [session.error, 'The previous complete sheet snapshot is still in place.']);
      return simpleResult_(method, '-1');
    }
    if (!session.iteratorId) session.step += 1;
    const progress = Math.max(1, Math.floor((session.step / REQUEST_STEPS.length) * 100));
    if (session.step >= REQUEST_STEPS.length) {
      lastPushResult = 'pending Apps Script acknowledgement';
      pushToAppsScript_(session);
    }
    return simpleResult_(method, String(progress));
  }

  if (method === 'connectionError') {
    log('connectionError:', params.hresult, params.message);
    return simpleResult_(method, 'done');
  }

  if (method === 'getLastError') {
    const session = sessions.get(params.ticket);
    return simpleResult_(method, session ? session.error : '');
  }

  if (method === 'closeConnection') {
    sessions.delete(params.ticket);
    log('closeConnection:', params.ticket);
    return simpleResult_(method, 'QuickBooks sheet push: ' + lastPushResult);
  }

  throw new Error('Unknown SOAP method: ' + method);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const server = http.createServer(function (req, res) {
  if (req.method !== 'POST') {
    // AppSupport in connector.qwc points here too, and QBWC expects it to
    // return 200 OK - answer any GET (health check / "Get Support" link)
    // instead of depending on an external URL.
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('qbwc-agent v' + AGENT_VERSION + ' is running.\n' +
      'Apps Script URL: ' + APPS_SCRIPT_URL + '\n' +
      'Last push: ' + lastPushResult + '\n');
    return;
  }
  const chunks = [];
  req.on('data', function (c) { chunks.push(c); });
  req.on('end', function () {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    try {
      const parsed = extractMethodAndParams_(bodyText);
      log('SOAP call:', parsed.method);
      const responseXml = handleMethod_(parsed.method, parsed.params);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(responseXml);
    } catch (err) {
      log('ERROR handling SOAP call:', err.message);
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Server error: ' + err.message);
    }
  });
});

server.listen(PORT, function () {
  log('QBWC agent v' + AGENT_VERSION + ' listening on http://localhost:' + PORT +
    '/ - register this URL in connector.qwc');
  // Echoing the target URL at startup makes "which deployment am I actually
  // pushing to?" answerable from the console, instead of having to inspect
  // the environment of an already-running process. This matters more than it
  // looks: the URL comes from the environment, so editing the example string
  // further up THIS FILE changes nothing. What is printed here is what will
  // actually be used.
  log('Will push to:', APPS_SCRIPT_URL);
  log('(That comes from $env:APPS_SCRIPT_URL - editing this file does not set it.)');

  // Caught at startup rather than at push time: a domain-scoped URL cannot
  // work from an unattended process, so there is no reason to let a whole
  // QuickBooks sync run before saying so.
  if (/\/a\/macros\//.test(APPS_SCRIPT_URL)) {
    banner_('THIS URL WILL FAIL - it is restricted to a Google Workspace domain', [
      'The URL contains "/a/macros/<domain>/", which means the deployment\'s',
      'access is set to your Workspace domain rather than "Anyone". Google will',
      'answer this agent with HTTP 401 every time - it has no signed-in session.',
      '',
      'It works when you paste it into your browser only because the browser',
      'sends your Google login. This process cannot.',
      '',
      'Fix: Deploy > Manage deployments > (pencil) > Who has access: "Anyone",',
      'Execute as: "Me" > Deploy. The correct URL then has no /a/macros/ part:',
      '  https://script.google.com/macros/s/<ID>/exec',
      '',
      'Set it with:  $env:APPS_SCRIPT_URL="<that url>"   then restart this agent.'
    ]);
  }
});
