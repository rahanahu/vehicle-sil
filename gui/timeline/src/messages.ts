// The words of the timeline page (timeline.html and the custom element), in English and Japanese. Every text that
// the page shows comes from here; names, units, values and messages from the file and the launcher are shown as they
// are. A value is a string, a function of named arguments that returns a string, or (for a paragraph with markup) an
// array of strings and [tag, text] pairs. Both languages have the same keys (verified by the dictionary tests).
// A page adds a language or changes a text with the element's messages property, without changing this file.

export type MessageArgs = Record<string, unknown>;
export type MessagePart = string | [string, string];
export type MessageEntry = string | MessagePart[] | ((args: MessageArgs) => string);
export type MessageDictionary = Record<string, MessageEntry>;

export const LANGUAGES = ['en', 'ja'] as const;
export type BuiltinLanguage = (typeof LANGUAGES)[number];

const hasLine = (line: unknown): boolean => line !== null && line !== undefined && line !== '';

const en: MessageDictionary = {
  // --- reading a file
  'file.named': ({ name }) => `"${name}"`,
  'file.this': 'The file',
  'file.howToWrite':
    'Open the file that "vehicle_sil_launch run <configuration> --scenario <scenario> --timeline <file>" wrote.',
  'read.notJson': ({ label, error, how }) => `${label} is not JSON (${error}). ${how}`,
  'read.notTimeline': ({ label, how }) =>
    `${label} is not a timeline file: it has no "vehicle_sil_timeline" key. ${how}`,
  'read.writtenBy': ({ version }) => ` (it was written by vehicle-sil ${version})`,
  'read.otherFormat': ({ label, format, by, known }) =>
    `${label} is timeline format ${format}${by}, and this page reads format ${known} only. ` +
    'Open it with the timeline page of the vehicle-sil version that wrote it.',
  'read.noScenario': ({ label, how }) =>
    `${label} has no "scenario" object, so it is not a whole timeline file. ${how}`,
  'read.badRecordedTo': ({ label, how }) =>
    `${label} has a missing or invalid "recorded_to_ms" value (expected a non-negative number or null), ` +
    `so it is not a whole timeline file. ${how}`,
  'read.noArray': ({ label, key, how }) =>
    `${label} has no "${key}" array, so it is not a whole timeline file. ${how}`,
  'read.notObject': ({ label, key, index, how }) =>
    `${label}: ${key}[${index}] is not an object, so the file cannot be read. ${how}`,
  'read.noName': ({ label, how }) =>
    `${label}: a variable has no "name", so the file cannot be read. ${how}`,
  'read.invalidField': ({ label, field, how }) =>
    `${label}: "${field}" has an invalid value, so the file cannot be read. ${how}`,

  // --- what the page says about parts it does not draw
  'compare.and': ' and ',
  'compare.or': ' or ',
  'compare.any': ({ expected }) => `any(${expected})`,
  'compare.availability': ({ state }) => `availability ${state}`,
  'compare.transition': ({ op }) => `transition ${op}`,
  'type.real': 'a number',
  'type.integer': 'an integer',
  'type.bool': 'true or false',
  'type.enum': 'the value of an item (an integer)',
  'series.what': ({ source }) => `the ${source} series`,
  'series.unknownSource': ({ what, source }) =>
    `${what} is not drawn: this page does not know the source "${source}".`,
  'series.unknownEncoding': ({ what, encoding }) =>
    `${what} is not drawn: this page does not know the encoding "${encoding}".`,
  'series.noPoints': ({ what }) => `${what} is not drawn: it has no "points" array.`,
  'series.noColumns': ({ what }) =>
    `${what} is not drawn: its "columns" have no "at_ms" or "value".`,
  'series.badPoint': ({ what }) => `${what} is not drawn: a point is not [time, value].`,
  'series.wrongType': ({ count, what, words, type, value, at }) =>
    `${count} value${count === 1 ? '' : 's'} of ${what} ${count === 1 ? 'is' : 'are'} not ${words}, ` +
    `as its type ${type} says, so ${count === 1 ? 'it is' : 'they are'} not drawn (the first: ${value} at ${at}).`,
  'series.rounded': ({ count, what, max }) =>
    `${count} value${count === 1 ? '' : 's'} of ${what} ${count === 1 ? 'is' : 'are'} beyond ` +
    `±${max}, which this page cannot hold exactly: shown rounded.`,
  'band.unknownMode': ({ step, mode }) =>
    `the condition of step ${step} is not drawn: this page does not know the mode "${mode}".`,
  'band.unknownCombinator': ({ step, combinator }) =>
    `the condition of step ${step} is not drawn: this page does not know the combinator "${combinator}".`,
  'band.unknownOp': ({ step, op }) =>
    `the condition of step ${step} is not drawn: this page does not know "${op}".`,
  'variable.unknownType': ({ type }) =>
    `its type "${type}" is not known to this page; the values are drawn as numbers.`,
  'write.notComputed': 'not computed',

  // --- the read-out beside a lane, and the states of sent values
  'word.sent': 'sent',
  'word.seen': 'seen',
  'word.availability': 'availability',
  'readout.availability': ({ state }) => `availability ${state}`,
  'readout.availabilityNone': 'unobserved',
  'readout.missing': ({ word }) => `${word}: values dropped at the file's limits`,
  'readout.wrongType': ({ word }) => `${word}: a value that is not of the type (see the note)`,
  'readout.value': ({ word, value }) => `${word} ${value}`,
  'readout.notKnown': ({ value }) => `${value} (not known whether the ECU applied it)`,
  'readout.notAppliedLastSent': ({ value, last }) =>
    `${value} (not applied; the ECU keeps what it had: the last value sent before is ${last}, ` +
    'and the file does not say whether it was applied)',
  'readout.notApplied': ({ value, has }) => `${value} (not applied; the ECU has ${has})`,
  'readout.hasUnknown': 'a value that is not known',
  'readout.hasEarlier': 'its earlier value',
  'readout.compare': ({ word, before, after }) => `${word} ${before} → ${after}`,
  'readout.compareDelta': ({ word, before, after, delta }) =>
    `${word} ${before} → ${after} (Δ ${delta})`,
  'readout.compareMissing': 'dropped',
  'readout.expectOk': ({ expected }) => `expected ${expected} (OK)`,
  'readout.expectNg': ({ expected, delta }) =>
    delta ? `expected ${expected} (NG, ${delta})` : `expected ${expected} (NG)`,
  'readout.expectPending': ({ expected }) => `expected ${expected}`,
  'readout.expectAnyOk': ({ expected }) => `expected any(${expected}) (OK)`,
  'readout.expectAnyNg': ({ expected }) => `expected any(${expected}) (NG)`,
  'readout.expectAnyPending': ({ expected }) => `expected any(${expected})`,

  // --- the writes of a failed step
  'writes.heading': ({ at }) => `Writes for ${at}`,
  'writes.explainApplied': 'Applied: in the ECU, although the step failed.',
  'writes.explainNotApplied':
    'Not applied: the ECU refused it, or it came after the refused write in the same command, or it was not sent.',
  'writes.explainNotKnown': 'Not known: no result says whether the ECU applied it.',
  'writes.pointDropped': "its point was dropped at the file's limits",
  'writes.causeAnd': ({ what }) => `the cause of the failure; ${what}`,
  'writes.notSentCause': 'not sent: the cause of the failure',
  'writes.notSent': 'not sent',
  'writes.cause': 'the cause of the failure',
  'writes.applied': 'applied',
  'writes.notApplied': 'not applied',
  'writes.notKnown': 'not known',
  'writes.colVariable': 'Variable',
  'writes.colValue': 'Value',
  'writes.colInEcu': 'In the ECU',
  'writes.colCause': 'Cause',

  // --- the page around the chart
  'page.title': 'Scenario timeline',
  'page.titleOf': ({ name }) => `${name} - timeline`,
  'page.scenario': 'Scenario',
  'page.open': 'Open a file',
  'page.openCompare': 'Compare baseline…',
  'page.openCompareLabel': 'Open a baseline timeline file to compare',
  'page.clearCompare': 'Clear comparison',
  'page.drop': [
    ['strong', 'Drop a timeline file here'],
    ', or choose one with ',
    ['em', 'Open a file'],
    '.',
  ],
  'page.what': [
    'A timeline file is the JSON that ',
    ['code', 'vehicle_sil_launch run <configuration> --scenario <scenario> --timeline <file>'],
    ' writes. Nothing leaves this computer: the page reads the file in the browser.',
  ],
  'page.showFailure': 'Show the failure',
  'page.showDivergence': 'Show divergence',
  'page.whole': 'Whole run',
  'page.zoomOut': 'Zoom out',
  'page.panLeft': 'Pan left',
  'page.panRight': 'Pan right',
  'page.unpinCursor': 'Unpin cursor',
  'page.clearRef': 'Clear Δt',
  'page.download': 'Download JSON',
  'page.hint':
    'Drag: zoom · Shift+drag: pan · Ctrl+wheel: zoom · Click: pin cursor · Shift+click: Δt reference · Esc: unpin',
  'page.help':
    "Steps: a bar from start to end, a tick where the result was decided, a thin line on to a wait's limit. " +
    'Shaded: the values a condition allows (green: it held; red: it did not; grey: not decided by it). ' +
    'Red dashed line: the failure. Grey on the right: after the end of the record. Sent values: red dashed where ' +
    'the ECU did not apply them, orange dotted where that is not known, and a thick grey line for the value the ECU ' +
    'kept where the file says that value was applied. Drag across the chart to zoom in, double-click for the whole ' +
    'run; hover (or focus the chart and use the arrow keys, + and - to zoom) for the values at a time.',
  'page.chartLabel':
    "The scenario's steps and variables over virtual time. The tables below hold the same contents.",
  'page.cannotShow': 'This file cannot be shown. ',
  'page.noName': '(a scenario without a name)',
  'manual.title': 'Manual run',
  'manual.titleFile': ({ file }) => `Manual run (${file})`,
  'manual.recordedTo': ({ count, to }) =>
    `Recorded ${count} signal${count === 1 ? '' : 's'} up to ${to}`,
  'manual.recordedEventsTo': ({ count, to }) =>
    `Recorded ${count} ECU event${count === 1 ? '' : 's'} up to ${to}`,
  'manual.recordedCanTo': ({ count, to }) =>
    `Recorded ${count} CAN frame${count === 1 ? '' : 's'} up to ${to}`,
  'manual.recordedSummaryTo': ({ items, to }) => `Recorded ${items} up to ${to}`,
  'manual.partSignals': ({ count }) => `${count} signal${count === 1 ? '' : 's'}`,
  'manual.partEvents': ({ count }) => `${count} ECU event${count === 1 ? '' : 's'}`,
  'manual.partCan': ({ count }) => `${count} CAN frame${count === 1 ? '' : 's'}`,
  'manual.partSep': ', ',
  'manual.recordedEmptyTo': ({ to }) => `No signals or ECU events recorded up to ${to}`,
  'manual.recordedEmptyAllTo': ({ to }) =>
    `No signals, ECU events, or CAN frames recorded up to ${to}`,
  'manual.nothingRecorded': 'Manual run: no samples recorded',
  'fact.file': 'timeline file',
  'fact.scenario': 'scenario',
  'fact.case': 'case',
  'fact.configuration': 'configuration',
  'fact.variant': 'variant',
  'fact.timeStep': 'controller time step',
  'fact.recordedTo': 'recorded to',
  'fact.recordedToAfterFailure': ({ to, tail }) => `${to} (+${tail} after failure)`,
  'fact.nothingRecorded': 'nothing recorded',
  'fact.version': 'vehicle-sil',
  'fact.param': 'param',

  // --- statuses of steps and of the scenario (the file's words, as the GUI says them)
  'status.passed': 'passed',
  'status.failed': 'failed',
  'status.unfinished': 'unfinished',
  'status.not_run': 'not run',
  'status.skipped': 'skipped',
  'status.incomplete': 'incomplete',

  // --- the summary above the chart
  'failure.heading': ({ step, at }) => `Step ${step} failed at ${at}`,
  'failure.stepHeadingUnknown': ({ step }) => `Step ${step} failed`,
  'failure.scenarioHeading': ({ at }) => `Scenario failed at ${at}`,
  'failure.scenarioHeadingUnknown': 'Scenario failed',
  'failure.where': ({ line, file }) =>
    hasLine(line) ? (file ? `line ${line} of ${file}` : `line ${line}`) : String(file || ''),
  'failure.calledFrom': 'Called from:',
  'passed.heading': ({ count }) => `Passed: ${count} step${count === 1 ? '' : 's'}`,
  'passed.noSteps': 'Passed (no scenario steps)',
  'passed.skipped': ({ count }) => `${count} skipped (see the table of steps).`,
  'notDecided.heading': ({ status }) => `Scenario ${status}`,
  'notDecided.notRun':
    'The scenario did not run, so there is nothing to draw. The findings below say why.',
  'notDecided.incomplete':
    'The scenario ended partway (incomplete): the run stopped before the scenario was decided. ' +
    'The findings below say why.',
  'notDecided.unknown': ({ status }) =>
    `The scenario ended with status "${status}", which this page does not know. ` +
    'The steps and findings below show what the file says.',
  'dropped.heading': 'Points are missing. ',
  'dropped.text':
    'The launcher dropped older points at the limits of the file, so these values are missing ' +
    '(shown as a shaded box with a dashed border): ',
  'dropped.item': ({ variable, source, count, from, to }) =>
    `${variable} (${source}): ${count} points from ${from} to ${to}`,
  'late.heading': 'ECU values arrived late in this run ',
  'late.text':
    '(control-link-late-values). The value series of another run of the same scenario can differ.',
  'conditions.heading': 'Not met',
  'conditions.was': ({ value }) => `it was ${value}`,
  'conditions.sampleOf': ({ at }) => ` (sample of ${at})`,
  'conditions.noSample': 'no sample came in the interval',
  'conditions.noValue': 'it had no value yet',
  'conditions.availTimes': ({ since, seen }) => `since ${since}, last seen at ${seen}`,
  'conditions.availSince': ({ since }) => `since ${since}`,
  'conditions.availSeenAt': ({ seen }) => `last seen at ${seen}`,
  'conditions.availWas': ({ state, times }) =>
    times ? `availability was ${state} (${times})` : `availability was ${state}`,
  'conditions.availNoValueSince': ({ state, times }) =>
    times
      ? `availability was ${state} (${times}), but no value sample arrived after it became ${state}`
      : `availability was ${state}, but no value sample arrived after it became ${state}`,
  'conditions.availNotReported': 'availability is not reported by the ECU',
  'conditions.availNoSampleYet': 'availability was not reported yet',
  'conditions.availNoSampleInWindow': 'no availability report arrived in the interval',
  'conditions.availDisconnected': 'participant was disconnected',
  'conditions.transPrev': ({ value, at }) => ` (previous ${value} at ${at})`,
  'conditions.transNoPriorSample': 'no prior sample yet',
  'conditions.transNoNewSampleAtTime': 'no new sample arrived at evaluation time',
  'conditions.transGenerationReset': 'prior history invalidated by ECU restart/reconnect',
  'conditions.transSequenceGap': 'sample sequence gap prevented consecutive comparison',
  'conditions.transDisconnected': 'participant was disconnected',
  'conditions.transNonFinite': 'sample value was non-finite',
  'conditions.availSep': '; ',
  'conditions.while': '; while ',
  'conditions.comparedSep': ', ',
  'conditions.comparedValue': ({ value }) => ` was ${value}`,
  'conditions.comparedNoSample': ' had no sample in the interval',
  'conditions.comparedNoValue': ' had no value yet',
  'conditions.rounded': ({ max }) =>
    `Integer values beyond ±${max} are rounded by the browser; see the failure message above for exact 64-bit values.`,
  'participants.label': 'Participants',

  // --- the tables below the chart
  'tables.steps': 'Steps',
  'tables.lines': 'Input lines',
  'tables.findings': 'Findings',
  'tables.count': ({ caption, count }) => `${caption} (${count})`,
  'tables.none': 'None.',
  'col.index': '#',
  'col.line': 'Line',
  'col.kind': 'Kind',
  'col.status': 'Status',
  'col.start': 'Start',
  'col.decided': 'Decided',
  'col.end': 'End',
  'col.step': 'Step',
  'col.result': 'Result',
  'col.variable': 'Variable',
  'col.from': 'From',
  'col.to': 'To',
  'col.base': 'Base',
  'col.text': 'Text',
  'col.severity': 'Severity',
  'col.code': 'Code',
  'col.message': 'Message',
  'step.expectSkipped': ({ why }) => `expect not checked: ${why}`,
  'step.showOnChart': 'Show this step on the chart',
  'line.inputs': 'inputs',
  'finding.codeOnly': '(code only)',

  // --- the chart
  'chart.inputs': 'Inputs: what the scenario sent (and saw)',
  'chart.others': 'Outputs and other variables: what the scenario saw',
  'chart.recorded': 'Recorded variables',
  'chart.noMatch': ({ names, have }) =>
    `No variable of this file matches ${names} (the variables option), so it has no lane. The file has ${have}.`,
  'compare.cannotShow': 'Cannot show baseline timeline: ',
  'compare.baselineOnlyVars': ({ count, names }) =>
    `Baseline has ${count} additional variable${count === 1 ? '' : 's'} not in this timeline: ${names}.`,
  'chart.showing': ({ from, to, start, end }) => `Showing ${from} to ${to} of ${start} to ${end}`,
  'chart.virtualTime': 'Virtual time',
  'chart.cursor': ({ at }) => `Cursor ${at}`,
  'chart.cursorPinned': ({ at }) => `Pinned ${at}`,
  'chart.cursorDelta': ({ at, delta }) => `${at} (Δt ${delta})`,
  'chart.unrecorded': 'unrecorded',
  'chart.hiddenVars': ({ count }) => `Hidden (${count}):`,
  'chart.restoreVar': ({ name }) => `Show ${name} again`,
  'chart.restoreAll': 'Restore all',
  'chart.resizeRail': 'Resize signal column',
  'chart.resizeRailHint': 'Drag to resize signal column (double-click to reset)',
  'chart.steps': 'Steps',
  'step.title': ({ index, kind, line, status }) =>
    hasLine(line)
      ? `Step ${index} (${kind}, line ${line}): ${status}`
      : `Step ${index} (${kind}): ${status}`,
  'step.titleInFile': ({ index, kind, file, line, status }) =>
    hasLine(line)
      ? `Step ${index} (${kind}, ${file} line ${line}): ${status}`
      : `Step ${index} (${kind}, ${file}): ${status}`,
  'step.times': ({ start, decided, end }) => `start ${start}, decided ${decided}, end ${end}`,
  'step.details': 'Step details',
  'step.simultaneousBadge': ({ count }) => `×${count}`,
  'step.simultaneousLabel': ({ at, count }) => `${count} simultaneous events at ${at}`,
  'step.simultaneousHeading': ({ at, count }) =>
    `${count} events at the same virtual time (${at}) — unordered; display order does not imply causal order`,
  'step.ariaLabel': ({ index, label, status, at }) => `Step ${index}: ${label} (${status}, ${at})`,
  'step.matchOnce': ({ from, to }) =>
    `All conditions must match together at least once between ${from} and ${to}`,
  'step.matchAt': ({ from }) => `Must match at ${from}`,
  'step.matchThroughout': ({ from, to }) => `Must match throughout ${from} to ${to}`,
  'step.matchAnyOnce': ({ from, to }) =>
    `Any one condition must hold at least once between ${from} and ${to} (all branches observed)`,
  'step.matchAnyAt': ({ from }) => `Any one condition must hold at ${from} (all branches observed)`,
  'step.matchAnyThroughout': ({ from, to }) =>
    `Any one condition must hold throughout ${from} to ${to} (all branches observed)`,
  'step.tooltipLine': ({ line, file }) => (file ? `${file} · line ${line}` : `line ${line}`),
  'lane.range': ({ min, max }) => `${min} to ${max}`,
  'lane.ecuStep': ({ ms }) => `step ${ms}`,
  'lane.label': ({ name }) => `${name}: values over virtual time`,
  'lane.hide': ({ name }) => `Hide ${name}`,
  'lane.note': ({ text }) => `Note: ${text}`,
  'lane.noValues': 'no values recorded',
  'lane.dropped': ({ count, source, from, to }) =>
    `${count} points of the ${source} series were dropped at the file's limits: values are missing from ` +
    `${from} to ${to}`,
  'legend.sent': 'sent',
  'legend.sentUpper': 'sent (upper)',
  'legend.seen': 'seen',
  'legend.seenLower': 'seen (lower)',
  'legend.notApplied': 'not applied',
  'legend.notKnown': 'not known',
  'legend.held': 'kept in the ECU',
  'legend.base': 'base',
  'legend.expect': 'expect',
  'legend.expectAny': 'expect (any)',
  'legend.baseline': 'baseline',
  'fit.toDeclared': ({ min, max }) => `Scale to declared range (${min} to ${max})`,
  'fit.toValues': ({ min, max }) => `Scale to fit values (${min} to ${max})`,
  'fit.declared': 'Y: Declared',
  'fit.values': 'Y: Fit',
  'line.title': ({ text, where, line }) =>
    hasLine(line) ? `${text} (${where}, line ${line})` : `${text} (${where})`,
  'line.titleInFile': ({ text, where, file, line }) =>
    hasLine(line) ? `${text} (${where}, ${file} line ${line})` : `${text} (${where}, ${file})`,
  'line.step': ({ step }) => `step ${step}`,
  'state.notApplied': 'Sent, and the ECU did not apply it',
  'state.notKnown': 'Sent; not known whether the ECU applied it',
  'state.held':
    'The value that stayed in the ECU: it was applied, and the writes after it were not',
  'state.at': ({ title, value, at }) => `${title}: ${value} at ${at}`,
  'state.fromTo': ({ title, value, from, to }) => `${title}: ${value} from ${from} to ${to}`,
  'state.from': ({ value, from }) => `${value} from ${from}`,
  'state.notAppliedSuffix': ' (not applied)',
  'state.notKnownSuffix': ' (not known)',
  'band.at': ({ at }) => `at ${at}`,
  'band.range': ({ from, to }) => `${from} to ${to}`,
  'band.limit': ({ limit }) => `, limit ${limit}`,
  'band.didNotHold': 'did not hold',
  'band.held': 'held',
  'band.stepStatus': ({ status }) => `step ${status}`,
  'band.title': ({ step, mode, compare, range, limit, result }) =>
    `Step ${step} (${mode}): ${compare}, ${range}${limit}: ${result}`,
  'band.titleAny': ({ step, mode, compare, range, limit, result }) =>
    `Step ${step} (${mode}, any): ${compare}, ${range}${limit}: ${result}`,
  'band.expect': ({ compare }) => `expect ${compare}`,
  'band.expectAny': ({ compare }) => `expect (any) ${compare}`,
  'band.sliceRange': ({ compare, from, to }) => `${compare} (${from} to ${to})`,
  'mark.noValueAt': ({ at }) => `No value at ${at}`,
  'mark.was': ({ value, at }) => `It was ${value} (sample of ${at}): the condition did not hold`,
  'mark.comparedNoValueAt': ({ at, variable }) =>
    `Compared variable had no value at ${at} for ${variable}`,
  'mark.comparedWas': ({ value, at, variable }) =>
    `Compared value was ${value} (sample of ${at}) for ${variable}`,
  'mark.noValue': 'no value',
  'mark.ngDiff': ({ expected, actual }) => `NG · Expected ${expected} / Actual ${actual}`,
  'mark.applied': 'applied',
  'mark.notSent': 'not sent',
  'mark.notApplied': 'not applied',
  'mark.notKnownWhether': 'not known whether applied',
  'mark.notKnown': 'not known',
  'mark.cause': ' (the cause of the failure)',
  'mark.write': ({ value, at, word, cause }) => `Write of ${value} for ${at}: ${word}${cause}`,
  'mark.label': ({ value, word }) => `${value} ${word}`,

  // --- loading (the element: src, data and token are its properties)
  'load.fileProtocol':
    'src works only on a page that comes from a web server, and this page was opened as a file. ' +
    'Give the file with the data property instead.',
  'load.notAddress': ({ src }) =>
    `src "${src}" is not an address. Name a timeline file on this page's own server.`,
  'load.otherOrigin': ({ origin, other }) =>
    `src must name a file on this page's own server (${origin}), and ${other} is another one, so the file ` +
    'was not loaded. Fetch the file yourself and give it with the data property.',
  'load.failed': ({ url, error }) => `${url} could not be loaded (${error}). Check the address.`,
  'load.redirected': ({ url }) =>
    `${url} answered with a redirect, and the element does not follow redirects (the token and the headers ` +
    'must not go to another address). Give src the address that the file is at.',
  'load.unauthorized':
    'HTTP 401: the server did not accept the token. Give the element the token of the GUI server (its token ' +
    'property), or open this screen from the GUI server: its screens keep the token in the tab, where the ' +
    'element finds it.',
  // --- loading on the timeline page (timeline.html): ?src=, a file dropped or chosen
  'pageLoad.cannotRead': ({ name, error }) =>
    `"${name}" could not be read (${error}). Choose the file again.`,
  'pageLoad.fileProtocol':
    '?src= works only when the page comes from a web server, and this page was opened as a file. ' +
    'Drop the timeline file on the page instead.',
  'pageLoad.notAddress': ({ src }) =>
    `?src=${src} is not an address. Name the timeline file on this server, or drop the file on the page.`,
  'pageLoad.otherOrigin': ({ origin, other }) =>
    `?src= must name a file on this page's own server (${origin}), and ${other} is another one, so the file ` +
    'was not loaded. Download the file and drop it on the page instead.',
  'pageLoad.failed': ({ url, error }) =>
    `${url} could not be loaded (${error}). Check the address, or drop the file on the page.`,
  'pageLoad.unauthorized':
    "HTTP 401: the GUI server did not accept this page's token. Open the timeline with a left click on the " +
    'GUI\'s "Timeline" link (a middle click or "Open link in new tab" does not pass the token on), or add ' +
    '"#token=<token>" from the address the GUI server printed to the end of this page\'s address.',
  'load.http': ({ status, message }) => `HTTP ${status}${message ? `: ${message}` : ''}`,

  // --- a value of an option that the element cannot use (in the browser's console)
  'warn.number': ({ name, value }) =>
    `<vehicle-sil-timeline>: ${name}="${value}" is not a number, so it is ignored. Write a number, such as 120.`,
  'warn.range': ({ from, to }) =>
    `<vehicle-sil-timeline>: from (${from}) is not before to (${to}), so the view does not change. ` +
    'Give from a smaller number than to.',
  'warn.hide': ({ value, known }) =>
    `<vehicle-sil-timeline>: hide has "${value}", which is not a part, so it is ignored. The parts: ${known}.`,
  'warn.theme': ({ value }) =>
    `<vehicle-sil-timeline>: theme="${value}" is not light, dark or auto, so the colours follow the page (auto).`,

  // --- virtual-time ECU events
  'events.count': ({ shown, total }) =>
    shown === total ? `ECU events (${total})` : `ECU events (${shown} / ${total})`,
  'events.allParticipants': 'All participants',
  'events.allLevels': 'All levels',
  'events.filterParticipant': 'Filter ECU events by participant',
  'events.filterLevel': 'Filter ECU events by level',
  'events.searchPlaceholder': 'Filter events…',
  'events.searchLabel': 'Filter ECU events by text',
  'events.visibleOnly': 'Visible range only',
  'events.noneMatching': 'No matching events.',
  'events.truncated': ({ shown, total }) => `Showing first ${shown} of ${total} matching events.`,
  'events.showAll': ({ count }) => `Show all (${count})`,
  'events.colTime': 'Time',
  'events.colDelta': 'Δt',
  'events.colParticipant': 'Participant',
  'events.colLevel': 'Level',
  'events.colText': 'Event',
  'events.pinRow': ({ at }) => `Pin cursor at ${at}`,
  'events.stripLabel': 'ECU events',
  'events.clusterLabel': ({ at, count }) => `${count} ECU events at ${at}`,
  'events.droppedHeading': 'ECU events were dropped. ',
  'events.droppedTimeline': ({ participant, count, from, to }) =>
    `${participant}: ${count} dropped (${from} to ${to})`,
  'events.droppedTimelineNoRange': ({ participant, count }) => `${participant}: ${count} dropped`,
  'events.droppedAgent': ({ participant, count }) =>
    `${participant}: ${count} dropped in ECU queue`,
  'events.enabledEmpty': 'ECU events (0): recording was enabled, and 0 ECU events were emitted.',
  'events.recordingDisabled':
    'ECU events: recording disabled (run with --record-events to capture ECU events).',
  'events.recordingUnknown':
    'ECU events: not included (recording state cannot be determined for this legacy timeline).',

  // --- virtual-time CAN frames
  'can.count': ({ shown, total }) =>
    shown === total ? `CAN frames (${total})` : `CAN frames (${shown} / ${total})`,
  'can.modeLabel': 'CAN display mode',
  'can.modeRaw': 'Raw CAN',
  'can.modeProtocol': 'J1939 frames',
  'can.tpRawNotice':
    'Per-frame 29-bit ID view: multi-frame J1939 TP transfers appear as raw 0xEC00 / 0xEB00 frames (use /can or .canlog query for reassembled messages).',
  'can.excludedStd': ({ count }) =>
    `${count} 11-bit standard frame${count === 1 ? '' : 's'} excluded in J1939 mode (switch to Raw CAN to view).`,
  'can.allNetworks': 'All networks',
  'can.filterNetwork': 'Filter CAN frames by network',
  'can.filterSrc': 'Filter by J1939 source address',
  'can.srcPlaceholder': 'Src 0x00',
  'can.filterDestMode': 'Filter by J1939 destination kind',
  'can.destAll': 'All Dest',
  'can.destSpecific': 'Specific (0x00..0xFE)',
  'can.destGlobal': '0xFF (PDU1)',
  'can.destNone': 'None (PDU2)',
  'can.filterDestAddr': 'Filter by J1939 destination address',
  'can.destAddrPlaceholder': 'Dest 0x21',
  'can.filterPgn': 'Filter by J1939 PGN',
  'can.pgnPlaceholder': 'PGN 0xF004',
  'can.searchPlaceholder': 'Filter ID or data…',
  'can.searchPlaceholderProtocol': 'Filter PGN, SA/DA, ID, or data…',
  'can.searchLabel': 'Filter CAN frames by ID, PGN, or hex data',
  'can.visibleOnly': 'Visible range only',
  'can.noneMatching': 'No matching CAN frames.',
  'can.truncated': ({ shown, total }) => `Showing first ${shown} of ${total} matching CAN frames.`,
  'can.showAll': ({ count }) => `Show all (${count})`,
  'can.colTime': 'Time',
  'can.colDelta': 'Δt',
  'can.colNetwork': 'Network',
  'can.colBus': 'Bus',
  'can.colId': 'CAN ID',
  'can.colSrc': 'Src',
  'can.colDest': 'Dest',
  'can.colPgn': 'PGN',
  'can.colDlc': 'DLC',
  'can.colData': 'Data',
  'can.flagRtr': 'RTR',
  'can.flagFd': 'FD',
  'can.pinRow': ({ at }) => `Pin cursor at ${at}`,
  'can.droppedHeading': 'CAN frames were dropped. ',
  'can.droppedTimeline': ({ network, count, from, to }) =>
    `${network}: ${count} dropped (${from} to ${to})`,
  'can.droppedTimelineNoRange': ({ network, count }) => `${network}: ${count} dropped`,
  'can.droppedUntimed': ({ network, count }) =>
    `${network}: ${count} untimed frame${count === 1 ? '' : 's'} dropped (no virtual timestamp)`,
  'can.externalLogPreviewEmpty': ({ total, retained }) =>
    `Inline preview is empty: this timeline declares ${total} CAN frames (${retained} retained) in an external .canlog file, with 0 inline preview frames in this JSON. Standalone browser view cannot inspect sibling files; use a server-hosted replay or CLI (vehicle_sil_control timeline can) to read the .canlog.`,
  'can.externalLogPreviewPartial': ({ inline, total, retained }) =>
    `Inline preview only: showing ${inline} inline frames from this JSON out of ${total} CAN frames declared in external .canlog (${retained} retained). Standalone browser view cannot inspect sibling files; use a server-hosted replay or CLI (vehicle_sil_control timeline can) for full .canlog queries.`,
  'can.externalLogPreviewComplete': ({ inline, total, retained }) =>
    `Inline preview (${inline} frames): this timeline also declares an external .canlog (${total} total, ${retained} retained). Standalone browser view displays inline JSON frames only and cannot inspect sibling .canlog files.`,

  // --- selective communication faults
  'faults.stripLabel': 'Faults',
  'faults.summaryCount': ({ total, applied, unapplied }) =>
    Number(unapplied) > 0
      ? `Communication faults: ${total} (${applied} applied, ${unapplied} unapplied)`
      : `Communication faults: ${applied} applied`,
  'faults.drawerCount': ({ total }) => `Communication faults (${total})`,
  'faults.placementSim': 'CAN bus simulator',
  'faults.placementGate': 'ECU gate',
  'faults.dirTx': 'TX',
  'faults.dirRx': 'RX',
  'faults.dirBoth': 'TX+RX',
  'faults.reasonScheduled': 'scheduled end',
  'faults.reasonCleared': 'cleared',
  'faults.reasonRunEnded': 'run ended',
  'faults.reasonAborted': 'aborted',
  'faults.unapplied': 'Unapplied',
  'faults.unappliedNoMatch': 'Unapplied (0 matched)',
  'faults.openEnded': ({ start }) => `${start} to ∞`,
  'faults.window': ({ start, end }) => `${start} to ${end}`,
  'faults.drops': ({ tx, rx }) => `TX ${tx} / RX ${rx}`,
  'faults.dropsUnmeasured': 'Unmeasured',
  'faults.dropsUnmeasuredShort': 'unmeasured',
  'faults.dropsReadoutUnmeasured': 'Drops: unmeasured',
  'faults.matched': ({ count }) => `matched ${count}`,
  'faults.barAriaLabel': ({
    index,
    placement,
    network,
    target,
    direction,
    window,
    drops,
    reason,
  }) =>
    `Fault #${index}: ${placement}, ${network}, ${target}, ${direction}, ${window}, drops ${drops}, ${reason}. Open CAN.`,
  'faults.barAriaLabelPin': ({
    index,
    placement,
    network,
    target,
    direction,
    window,
    drops,
    reason,
  }) =>
    `Fault #${index}: ${placement}, ${network}, ${target}, ${direction}, ${window}, drops ${drops}, ${reason}. Pin cursor.`,
  'faults.readout': ({ placement, network, target, direction, window, drops, reason }) =>
    `${placement} · ${network} · ${target} · ${direction} · ${window} · ${drops} · ${reason}`,
  'faults.openCan': 'Open CAN',
  'faults.openCanLabel': ({ at, index, target, network }) =>
    `Open CAN at ${at} for fault #${index} (${target} on ${network})`,
  'faults.pinRow': ({ at }) => `Pin cursor at ${at}`,
  'faults.colIndex': '#',
  'faults.colPlacement': 'Placement',
  'faults.colNetwork': 'Network',
  'faults.colTarget': 'Target',
  'faults.colDirection': 'Direction',
  'faults.colRequested': 'Requested',
  'faults.colEffective': 'Effective',
  'faults.colEndReason': 'End reason',
  'faults.colDrops': 'Drops',
  'faults.colMatched': 'Matched',
  'faults.colAction': 'Action',
};

const ja: MessageDictionary = {
  // --- ファイルを読む
  'file.named': ({ name }) => `「${name}」`,
  'file.this': 'このファイル',
  'file.howToWrite':
    '「vehicle_sil_launch run <構成ファイル> --scenario <シナリオ> --timeline <ファイル>」が書いたファイルを開いてください。',
  'read.notJson': ({ label, error, how }) => `${label}は JSON ではありません（${error}）。${how}`,
  'read.notTimeline': ({ label, how }) =>
    `${label}は時間の軸のファイルではありません。キー "vehicle_sil_timeline" がありません。${how}`,
  'read.writtenBy': ({ version }) => `（vehicle-sil ${version} が書いたもの）`,
  'read.otherFormat': ({ label, format, by, known }) =>
    `${label}は時間の軸の形の版 ${format}${by}で、このページが読むのは版 ${known} だけです。` +
    'ファイルを書いた版の vehicle-sil の、時間の軸のページで開いてください。',
  'read.noScenario': ({ label, how }) =>
    `${label}にはオブジェクト "scenario" がないので、時間の軸のファイルの全体ではありません。${how}`,
  'read.badRecordedTo': ({ label, how }) =>
    `${label}の "recorded_to_ms" がないか不正な値です（0 以上の数か null が必要です）。時間の軸のファイルの全体ではありません。${how}`,
  'read.noArray': ({ label, key, how }) =>
    `${label}には配列 "${key}" がないので、時間の軸のファイルの全体ではありません。${how}`,
  'read.notObject': ({ label, key, index, how }) =>
    `${label}: ${key}[${index}] がオブジェクトではないので、ファイルを読めません。${how}`,
  'read.noName': ({ label, how }) =>
    `${label}: "name" のない変数があるので、ファイルを読めません。${how}`,
  'read.invalidField': ({ label, field, how }) =>
    `${label}: "${field}" の値が不正なので、ファイルを読めません。${how}`,

  // --- 描かない部分について
  'compare.and': ' かつ ',
  'compare.or': ' または ',
  'compare.any': ({ expected }) => `いずれか(${expected})`,
  'compare.availability': ({ state }) => `利用状態 ${state}`,
  'compare.transition': ({ op }) => `遷移 ${op}`,
  'type.real': '数',
  'type.integer': '整数',
  'type.bool': 'true か false',
  'type.enum': '項目の値（整数）',
  'series.what': ({ source }) => `系列 ${source}`,
  'series.unknownSource': ({ what, source }) =>
    `${what}は描きません。このページは source "${source}" を知りません。`,
  'series.unknownEncoding': ({ what, encoding }) =>
    `${what}は描きません。このページは encoding "${encoding}" を知りません。`,
  'series.noPoints': ({ what }) => `${what}は描きません。配列 "points" がありません。`,
  'series.noColumns': ({ what }) =>
    `${what}は描きません。"columns" に "at_ms" か "value" がありません。`,
  'series.badPoint': ({ what }) => `${what}は描きません。[時刻, 値] でない点があります。`,
  'series.wrongType': ({ count, what, words, type, value, at }) =>
    `${what}の値のうち ${count} 個は、型 ${type} が言う${words}ではないので、描きません（最初のもの: ${at} の ${value}）。`,
  'series.rounded': ({ count, what, max }) =>
    `${what}の値のうち ${count} 個は ±${max} を超えていて、このページでは正確に持てません。丸めて出します。`,
  'band.unknownMode': ({ step, mode }) =>
    `手順 ${step} の条件は描きません。このページは mode "${mode}" を知りません。`,
  'band.unknownCombinator': ({ step, combinator }) =>
    `手順 ${step} の条件は描きません。このページは combinator "${combinator}" を知りません。`,
  'band.unknownOp': ({ step, op }) =>
    `手順 ${step} の条件は描きません。このページは "${op}" を知りません。`,
  'variable.unknownType': ({ type }) =>
    `型 "${type}" をこのページは知りません。値は数として描きます。`,
  'write.notComputed': '計算されていない',

  // --- 段の横の読み値と、送った値の状態
  'word.sent': '送った値',
  'word.seen': '見た値',
  'word.availability': '利用状態',
  'readout.availability': ({ state }) => `利用状態 ${state}`,
  'readout.availabilityNone': '未観測',
  'readout.missing': ({ word }) => `${word}: ファイルの上限で捨てた値`,
  'readout.wrongType': ({ word }) => `${word}: 型に合わない値（注記を見てください）`,
  'readout.value': ({ word, value }) => `${word} ${value}`,
  'readout.notKnown': ({ value }) => `${value}（ECU に入ったか不明）`,
  'readout.notAppliedLastSent': ({ value, last }) =>
    `${value}（入らなかった。ECU は前の値のまま。その前に送った最後の値は ${last} で、` +
    'それが入ったかはファイルにありません）',
  'readout.notApplied': ({ value, has }) => `${value}（入らなかった。ECU の値は ${has}）`,
  'readout.hasUnknown': 'わからない値',
  'readout.hasEarlier': '前の値',
  'readout.compare': ({ word, before, after }) => `${word} ${before} → ${after}`,
  'readout.compareDelta': ({ word, before, after, delta }) =>
    `${word} ${before} → ${after} (Δ ${delta})`,
  'readout.compareMissing': '欠落',
  'readout.expectOk': ({ expected }) => `期待 ${expected}（OK）`,
  'readout.expectNg': ({ expected, delta }) =>
    delta ? `期待 ${expected}（NG、${delta}）` : `期待 ${expected}（NG）`,
  'readout.expectPending': ({ expected }) => `期待 ${expected}`,
  'readout.expectAnyOk': ({ expected }) => `期待 いずれか(${expected})（OK）`,
  'readout.expectAnyNg': ({ expected }) => `期待 いずれか(${expected})（NG）`,
  'readout.expectAnyPending': ({ expected }) => `期待 いずれか(${expected})`,

  // --- 失敗した手順の書き込み
  'writes.heading': ({ at }) => `${at} の書き込み`,
  'writes.explainApplied': '入った: 手順は失敗したが、ECU に入った。',
  'writes.explainNotApplied':
    '入らなかった: ECU が断った、同じコマンドで断られた書き込みより後だった、または送っていない。',
  'writes.explainNotKnown': '不明: ECU に入ったかを言う結果がない。',
  'writes.pointDropped': 'その点はファイルの上限で捨てた',
  'writes.causeAnd': ({ what }) => `失敗の原因。${what}`,
  'writes.notSentCause': '送っていない: 失敗の原因',
  'writes.notSent': '送っていない',
  'writes.cause': '失敗の原因',
  'writes.applied': '入った',
  'writes.notApplied': '入らなかった',
  'writes.notKnown': '不明',
  'writes.colVariable': '変数',
  'writes.colValue': '値',
  'writes.colInEcu': 'ECU に',
  'writes.colCause': '原因',

  // --- 図のまわり
  'page.title': 'シナリオの時間の軸',
  'page.titleOf': ({ name }) => `${name} - 時間の軸`,
  'page.scenario': 'シナリオ',
  'page.open': 'ファイルを開く',
  'page.openCompare': '基準と比較…',
  'page.openCompareLabel': '比較する基準タイムラインを選択',
  'page.clearCompare': '比較を解除',
  'page.drop': [
    ['strong', '時間の軸のファイルをここに落とす'],
    'か、',
    ['em', 'ファイルを開く'],
    'で選びます。',
  ],
  'page.what': [
    '時間の軸のファイルは、',
    ['code', 'vehicle_sil_launch run <構成ファイル> --scenario <シナリオ> --timeline <ファイル>'],
    ' が書く JSON です。ページはファイルをブラウザの中で読み、このコンピューターの外に何も送りません。',
  ],
  'page.showFailure': '失敗の所',
  'page.showDivergence': '乖離を見る',
  'page.whole': '実行の全体',
  'page.zoomOut': '縮小',
  'page.panLeft': '左へ移動',
  'page.panRight': '右へ移動',
  'page.unpinCursor': 'カーソル固定を解除',
  'page.clearRef': 'Δt を解除',
  'page.download': 'JSON をダウンロード',
  'page.hint':
    'ドラッグ: 拡大 · Shift+ドラッグ: 移動 · Ctrl+ホイール: 拡大縮小 · クリック: カーソル固定 · Shift+クリック: Δt基準 · Esc: 解除',
  'page.help':
    '手順: 始まりから終わりまでの棒、結果が決まった所の縦線、待つ手順の上限までの細い線。' +
    '帯: 条件が許す値（緑は成り立った、赤は成り立たなかった、灰はその条件では決まらなかった）。' +
    '赤の破線: 失敗の時刻。右の灰: 記録の終わりより後。送った値: ECU に入らなかったものは赤の破線、' +
    '入ったか不明なものはオレンジの点線、入ったとファイルが言う値のうち ECU に残った値は太い灰の線。' +
    '図の上をドラッグすると拡大し、ダブルクリックで実行の全体に戻ります。' +
    'ある時刻の値は、図の上に置くと出ます（図にフォーカスして矢印キー、+ と - で拡大と縮小）。',
  'page.chartLabel': 'シナリオの手順と変数を仮想時刻で並べた図。下の表に同じ内容があります。',
  'page.cannotShow': 'このファイルは表示できません。',
  'page.noName': '（名前のないシナリオ）',
  'manual.title': '手動実行',
  'manual.titleFile': ({ file }) => `手動実行（${file}）`,
  'manual.recordedTo': ({ count, to }) => `${count} 個の信号を ${to} まで記録しました`,
  'manual.recordedEventsTo': ({ count, to }) =>
    `${count} 件の ECU イベントを ${to} まで記録しました`,
  'manual.recordedCanTo': ({ count, to }) => `${count} 件の CAN フレームを ${to} まで記録しました`,
  'manual.recordedSummaryTo': ({ items, to }) => `${items}を ${to} まで記録しました`,
  'manual.partSignals': ({ count }) => `${count} 個の信号`,
  'manual.partEvents': ({ count }) => `${count} 件の ECU イベント`,
  'manual.partCan': ({ count }) => `${count} 件の CAN フレーム`,
  'manual.partSep': '・',
  'manual.recordedEmptyTo': ({ to }) => `${to} までに記録された信号や ECU イベントはありません`,
  'manual.recordedEmptyAllTo': ({ to }) =>
    `${to} までに記録された信号・ECU イベント・CAN フレームはありません`,
  'manual.nothingRecorded': '手動実行: 記録されたサンプルはありません',
  'fact.file': '時間の軸のファイル',
  'fact.scenario': 'シナリオ',
  'fact.case': 'ケース',
  'fact.configuration': '構成ファイル',
  'fact.variant': 'variant',
  'fact.timeStep': 'コントローラーの時間の刻み',
  'fact.recordedTo': '記録の終わり',
  'fact.recordedToAfterFailure': ({ to, tail }) => `${to}（失敗後 +${tail}）`,
  'fact.nothingRecorded': '記録なし',
  'fact.version': 'vehicle-sil',
  'fact.param': 'パラメーター',

  // --- 手順とシナリオの状態（GUI と同じ言い方）
  'status.passed': '通った',
  'status.failed': '失敗',
  'status.unfinished': '途中で終わった',
  'status.not_run': '動かなかった',
  'status.skipped': '飛ばした',
  'status.incomplete': '終わる前に止まった',

  // --- 図の上の要約
  'failure.heading': ({ step, at }) => `手順 ${step} が ${at} で失敗しました`,
  'failure.stepHeadingUnknown': ({ step }) => `手順 ${step} が失敗しました`,
  'failure.scenarioHeading': ({ at }) => `シナリオが ${at} で失敗しました`,
  'failure.scenarioHeadingUnknown': 'シナリオが失敗しました',
  'failure.where': ({ line, file }) =>
    hasLine(line) ? (file ? `${file} の ${line} 行` : `${line} 行`) : String(file || ''),
  'failure.calledFrom': '呼び出し元:',
  'passed.heading': ({ count }) => `通りました: ${count} 個の手順`,
  'passed.noSteps': '通りました（シナリオの手順なし）',
  'passed.skipped': ({ count }) => `${count} 個を飛ばしました（手順の表を見てください）。`,
  'notDecided.heading': ({ status }) => `シナリオ: ${status}`,
  'notDecided.notRun':
    'シナリオは動かなかったので、描くものがありません。理由は下の指摘にあります。',
  'notDecided.incomplete':
    'シナリオは途中で終わりました（incomplete）。シナリオの結果が決まる前に実行が止まりました。' +
    '理由は下の指摘にあります。',
  'notDecided.unknown': ({ status }) =>
    `シナリオは状態 "${status}" で終わりましたが、このページはこの状態を知りません。` +
    'ファイルにあるものを、下の手順と指摘に出します。',
  'dropped.heading': '点が欠けています。',
  'dropped.text':
    'ランチャーがファイルの上限で古い点を捨てたので、次の値が欠けています（破線の枠の、塗った箱で示します）: ',
  'dropped.item': ({ variable, source, count, from, to }) =>
    `${variable}（${source}）: ${from} から ${to} までの ${count} 点`,
  'late.heading': 'この実行では、ECU の値が遅れて届きました',
  'late.text':
    '（control-link-late-values）。同じシナリオの別の実行では、値の系列が違うことがあります。',
  'conditions.heading': '成り立たなかった条件',
  'conditions.was': ({ value }) => `値は ${value}`,
  'conditions.sampleOf': ({ at }) => `（${at} のサンプル）`,
  'conditions.noSample': '区間の中にサンプルが来なかった',
  'conditions.noValue': 'まだ値がなかった',
  'conditions.availTimes': ({ since, seen }) => `${since} から、最終確認 ${seen}`,
  'conditions.availSince': ({ since }) => `${since} から`,
  'conditions.availSeenAt': ({ seen }) => `最終確認 ${seen}`,
  'conditions.availWas': ({ state, times }) =>
    times ? `利用状態は ${state}（${times}）` : `利用状態は ${state}`,
  'conditions.availNoValueSince': ({ state, times }) =>
    times
      ? `利用状態は ${state}（${times}）だが、遷移後の値サンプルがまだない`
      : `利用状態は ${state} だが、遷移後の値サンプルがまだない`,
  'conditions.availNotReported': 'ECU が利用状態を報告していない',
  'conditions.availNoSampleYet': '利用状態がまだ報告されていない',
  'conditions.availNoSampleInWindow': '区間の中に利用状態の報告が来なかった',
  'conditions.availDisconnected': 'participant が切断された',
  'conditions.transPrev': ({ value, at }) => `（前サンプル ${value} @ ${at}）`,
  'conditions.transNoPriorSample': '前サンプルがまだない',
  'conditions.transNoNewSampleAtTime': '評価時刻に新しいサンプルが届かなかった',
  'conditions.transGenerationReset': 'ECU 再起動・再接続により前サンプル履歴が無効化された',
  'conditions.transSequenceGap': 'サンプル連番の欠落により連続比較できなかった',
  'conditions.transDisconnected': 'participant が切断された',
  'conditions.transNonFinite': 'サンプル値が非有限（NaN/Inf）だった',
  'conditions.availSep': '。',
  'conditions.while': '。比較対象の ',
  'conditions.comparedSep': '、',
  'conditions.comparedValue': ({ value }) => ` は ${value}`,
  'conditions.comparedNoSample': ' は区間の中にサンプルが来なかった',
  'conditions.comparedNoValue': ' はまだ値がなかった',
  'conditions.rounded': ({ max }) =>
    `±${max} を超える整数はブラウザーで丸められます。正確な 64 ビット整数は上の失敗メッセージを確認してください。`,
  'participants.label': 'participant',

  // --- 図の下の表
  'tables.steps': '手順',
  'tables.lines': '入力の線',
  'tables.findings': '指摘',
  'tables.count': ({ caption, count }) => `${caption}（${count}）`,
  'tables.none': 'ありません。',
  'col.index': '#',
  'col.line': '行',
  'col.kind': '種類',
  'col.status': '状態',
  'col.start': '始まり',
  'col.decided': '決まった',
  'col.end': '終わり',
  'col.step': '手順',
  'col.result': '結果',
  'col.variable': '変数',
  'col.from': 'から',
  'col.to': 'まで',
  'col.base': '基準',
  'col.text': '文',
  'col.severity': '重さ',
  'col.code': 'code',
  'col.message': '文面',
  'step.expectSkipped': ({ why }) => `expect を確かめていない: ${why}`,
  'step.showOnChart': 'この手順を図で見る',
  'line.inputs': '入力',
  'finding.codeOnly': '（code だけ）',

  // --- 図
  'chart.inputs': '入力: シナリオが送った値（と見た値）',
  'chart.others': '出力とほかの変数: シナリオが見た値',
  'chart.recorded': '記録した変数',
  'chart.noMatch': ({ names, have }) =>
    `${names} に当たる変数がこのファイルにないので（variables の設定）、そのレーンはありません。ファイルの変数: ${have}。`,
  'compare.cannotShow': '基準タイムラインを表示できません: ',
  'compare.baselineOnlyVars': ({ count, names }) =>
    `基準タイムラインにのみ存在する変数が ${count} 件あります: ${names}。`,
  'chart.showing': ({ from, to, start, end }) =>
    `${start} から ${end} のうち、${from} から ${to} を表示`,
  'chart.virtualTime': '仮想時刻',
  'chart.cursor': ({ at }) => `カーソル ${at}`,
  'chart.cursorPinned': ({ at }) => `固定 ${at}`,
  'chart.cursorDelta': ({ at, delta }) => `${at}（Δt ${delta}）`,
  'chart.unrecorded': '未記録',
  'chart.hiddenVars': ({ count }) => `非表示（${count}）:`,
  'chart.restoreVar': ({ name }) => `${name} を再表示`,
  'chart.restoreAll': 'すべて戻す',
  'chart.resizeRail': '信号列の幅を変更',
  'chart.resizeRailHint': 'ドラッグして信号列の幅を変更（ダブルクリックで既定に戻す）',
  'chart.steps': '手順',
  'step.title': ({ index, kind, line, status }) =>
    hasLine(line)
      ? `手順 ${index}（${kind}、${line} 行）: ${status}`
      : `手順 ${index}（${kind}）: ${status}`,
  'step.titleInFile': ({ index, kind, file, line, status }) =>
    hasLine(line)
      ? `手順 ${index}（${kind}、${file} ${line} 行）: ${status}`
      : `手順 ${index}（${kind}、${file}）: ${status}`,
  'step.times': ({ start, decided, end }) => `始まり ${start}、決まった ${decided}、終わり ${end}`,
  'step.details': '手順の詳細',
  'step.simultaneousBadge': ({ count }) => `×${count}`,
  'step.simultaneousLabel': ({ at, count }) => `${at} の同時刻イベント ${count} 件`,
  'step.simultaneousHeading': ({ at, count }) =>
    `同一仮想時刻（${at}）のイベント ${count} 件 — 順不同（表示順は因果関係を示しません）`,
  'step.ariaLabel': ({ index, label, status, at }) => `手順 ${index}: ${label}（${status}、${at}）`,
  'step.matchOnce': ({ from, to }) => `${from} から ${to} までにすべての条件が同時に成立すれば成功`,
  'step.matchAt': ({ from }) => `${from} に成立すること`,
  'step.matchThroughout': ({ from, to }) => `${from} から ${to} まで成立し続けること`,
  'step.matchAnyOnce': ({ from, to }) =>
    `${from} から ${to} までにいずれか 1 つの条件が成立すれば成功（全枝の観測が必要）`,
  'step.matchAnyAt': ({ from }) =>
    `${from} にいずれか 1 つの条件が成立すること（全枝の観測が必要）`,
  'step.matchAnyThroughout': ({ from, to }) =>
    `${from} から ${to} までいずれか 1 つの条件が成立し続けること（全枝の観測が必要）`,
  'step.tooltipLine': ({ line, file }) => (file ? `${file} · ${line} 行` : `${line} 行`),
  'lane.range': ({ min, max }) => `${min} から ${max}`,
  'lane.ecuStep': ({ ms }) => `刻み ${ms}`,
  'lane.label': ({ name }) => `${name}: 仮想時刻での値`,
  'lane.hide': ({ name }) => `${name} を隠す`,
  'lane.note': ({ text }) => `注記: ${text}`,
  'lane.noValues': '値の記録なし',
  'lane.dropped': ({ count, source, from, to }) =>
    `系列 ${source} の ${count} 点を、ファイルの上限で捨てました。${from} から ${to} までの値が欠けています`,
  'legend.sent': '送った値',
  'legend.sentUpper': '送った値（上）',
  'legend.seen': '見た値',
  'legend.seenLower': '見た値（下）',
  'legend.notApplied': '入らなかった',
  'legend.notKnown': '不明',
  'legend.held': 'ECU に残った値',
  'legend.base': '基準',
  'legend.expect': '期待値',
  'legend.expectAny': '期待値（いずれか）',
  'legend.baseline': '基準',
  'fit.toDeclared': ({ min, max }) => `宣言の範囲（${min} 〜 ${max}）に切替`,
  'fit.toValues': ({ min, max }) => `値に合わせた範囲（${min} 〜 ${max}）に切替`,
  'fit.declared': 'Y: 範囲',
  'fit.values': 'Y: 値',
  'line.title': ({ text, where, line }) =>
    hasLine(line) ? `${text}（${where}、${line} 行）` : `${text}（${where}）`,
  'line.titleInFile': ({ text, where, file, line }) =>
    hasLine(line) ? `${text}（${where}、${file} ${line} 行）` : `${text}（${where}、${file}）`,
  'line.step': ({ step }) => `手順 ${step}`,
  'state.notApplied': '送ったが、ECU に入らなかった',
  'state.notKnown': '送ったが、ECU に入ったか不明',
  'state.held': 'ECU に残った値: これは入り、その後の書き込みは入らなかった',
  'state.at': ({ title, value, at }) => `${title}: ${at} の ${value}`,
  'state.fromTo': ({ title, value, from, to }) => `${title}: ${from} から ${to} まで ${value}`,
  'state.from': ({ value, from }) => `${from} から ${value}`,
  'state.notAppliedSuffix': '（入らなかった）',
  'state.notKnownSuffix': '（不明）',
  'band.at': ({ at }) => `${at} で`,
  'band.range': ({ from, to }) => `${from} から ${to}`,
  'band.limit': ({ limit }) => `、上限 ${limit}`,
  'band.didNotHold': '成り立たなかった',
  'band.held': '成り立った',
  'band.stepStatus': ({ status }) => `手順は ${status}`,
  'band.title': ({ step, mode, compare, range, limit, result }) =>
    `手順 ${step}（${mode}）: ${compare}、${range}${limit}: ${result}`,
  'band.titleAny': ({ step, mode, compare, range, limit, result }) =>
    `手順 ${step}（${mode}、いずれか）: ${compare}、${range}${limit}: ${result}`,
  'band.expect': ({ compare }) => `期待 ${compare}`,
  'band.expectAny': ({ compare }) => `期待（いずれか） ${compare}`,
  'band.sliceRange': ({ compare, from, to }) => `${compare}（${from} から ${to}）`,
  'mark.noValueAt': ({ at }) => `${at} に値がない`,
  'mark.was': ({ value, at }) => `値は ${value}（${at} のサンプル）: 条件は成り立たなかった`,
  'mark.comparedNoValueAt': ({ at, variable }) =>
    `比較対象の変数は ${at} に値がなかった: ${variable} の条件`,
  'mark.comparedWas': ({ value, at, variable }) =>
    `比較対象の値は ${value}（${at} のサンプル）: ${variable} の条件`,
  'mark.noValue': '値なし',
  'mark.ngDiff': ({ expected, actual }) => `NG · 期待 ${expected} / 実測 ${actual}`,
  'mark.applied': '入った',
  'mark.notSent': '送っていない',
  'mark.notApplied': '入らなかった',
  'mark.notKnownWhether': '入ったか不明',
  'mark.notKnown': '不明',
  'mark.cause': '（失敗の原因）',
  'mark.write': ({ value, at, word, cause }) => `${at} の ${value} の書き込み: ${word}${cause}`,
  'mark.label': ({ value, word }) => `${value} ${word}`,

  // --- 読み込み（要素: src、data、token は要素のプロパティ）
  'load.fileProtocol':
    'src は、Web サーバーから開いたページでだけ使えます。このページはファイルとして開いています。' +
    'ファイルは data のプロパティで渡してください。',
  'load.notAddress': ({ src }) =>
    `src の「${src}」はアドレスではありません。このページと同じサーバーの時間の軸のファイルを指してください。`,
  'load.otherOrigin': ({ origin, other }) =>
    `src は、このページと同じサーバー（${origin}）のファイルを指す必要があります。${other} は別のサーバーなので、` +
    '読みませんでした。ファイルを自分で取得して、data のプロパティで渡してください。',
  'load.failed': ({ url, error }) =>
    `${url} を読み込めませんでした（${error}）。アドレスを確かめてください。`,
  'load.redirected': ({ url }) =>
    `${url} は転送で答えました。要素は転送をたどりません（トークンとヘッダーを別のアドレスへ送らないため）。` +
    'src には、ファイルのあるアドレスを書いてください。',
  'load.unauthorized':
    'HTTP 401: サーバーがトークンを受け付けませんでした。GUI サーバーのトークンを要素に渡すか（token のプロパティ）、' +
    'この画面を GUI サーバーから開いてください。GUI サーバーの画面はトークンをタブに持ち、要素はそれを使います。',
  // --- 時間の軸のページ（timeline.html）での読み込み: ?src=、落とした・選んだファイル
  'pageLoad.cannotRead': ({ name, error }) =>
    `「${name}」を読めませんでした（${error}）。ファイルを選び直してください。`,
  'pageLoad.fileProtocol':
    '?src= は、ページを Web サーバーから開いたときだけ使えます。このページはファイルとして開いています。' +
    '時間の軸のファイルをページに落としてください。',
  'pageLoad.notAddress': ({ src }) =>
    `?src=${src} はアドレスではありません。このサーバーの時間の軸のファイルを指すか、ファイルをページに落としてください。`,
  'pageLoad.otherOrigin': ({ origin, other }) =>
    `?src= は、このページと同じサーバー（${origin}）のファイルを指す必要があります。${other} は別のサーバーなので、` +
    '読みませんでした。ファイルをダウンロードして、ページに落としてください。',
  'pageLoad.failed': ({ url, error }) =>
    `${url} を読み込めませんでした（${error}）。アドレスを確かめるか、ファイルをページに落としてください。`,
  'pageLoad.unauthorized':
    'HTTP 401: GUI サーバーが、このページのトークンを受け付けませんでした。GUI の「時間の軸」のリンクを左クリックで' +
    '開いてください（中ボタンや「新しいタブで開く」では、トークンが渡りません）。または、GUI サーバーが表示した' +
    'アドレスの「#token=<トークン>」を、このページのアドレスの末尾に付けてください。',
  'load.http': ({ status, message }) => `HTTP ${status}${message ? `: ${message}` : ''}`,

  // --- 要素が使えない設定の値（ブラウザーのコンソールに）
  'warn.number': ({ name, value }) =>
    `<vehicle-sil-timeline>: ${name}="${value}" は数でないので、使いません。120 のような数を書いてください。`,
  'warn.range': ({ from, to }) =>
    `<vehicle-sil-timeline>: from（${from}）が to（${to}）より前でないので、出す範囲を変えません。` +
    'from には to より小さい数を書いてください。',
  'warn.hide': ({ value, known }) =>
    `<vehicle-sil-timeline>: hide の「${value}」は部分の名前でないので、使いません。部分: ${known}。`,
  'warn.theme': ({ value }) =>
    `<vehicle-sil-timeline>: theme="${value}" は light、dark、auto のどれでもないので、色はページに従います（auto）。`,

  // --- 仮想時刻付き ECU イベント
  'events.count': ({ shown, total }) =>
    shown === total ? `ECU イベント（${total}）` : `ECU イベント（${shown} / ${total}）`,
  'events.allParticipants': 'すべての participant',
  'events.allLevels': 'すべてのレベル',
  'events.filterParticipant': 'participant で ECU イベントを絞り込み',
  'events.filterLevel': 'レベルで ECU イベントを絞り込み',
  'events.searchPlaceholder': 'イベントを絞り込み…',
  'events.searchLabel': '文字で ECU イベントを絞り込み',
  'events.visibleOnly': '表示範囲のみ',
  'events.noneMatching': '条件に合うイベントがありません。',
  'events.truncated': ({ shown, total }) =>
    `一致した ${total} 件のうち先頭 ${shown} 件を表示しています。`,
  'events.showAll': ({ count }) => `すべて表示（${count}）`,
  'events.colTime': '時刻',
  'events.colDelta': 'Δt',
  'events.colParticipant': 'participant',
  'events.colLevel': 'レベル',
  'events.colText': '内容',
  'events.pinRow': ({ at }) => `${at} にカーソルを固定`,
  'events.stripLabel': 'ECU イベント',
  'events.clusterLabel': ({ at, count }) => `${at} の ECU イベント ${count} 件`,
  'events.droppedHeading': '一部の ECU イベントが欠けています。',
  'events.droppedTimeline': ({ participant, count, from, to }) =>
    `${participant}: ${count} 件欠落（${from}〜${to}）`,
  'events.droppedTimelineNoRange': ({ participant, count }) => `${participant}: ${count} 件欠落`,
  'events.droppedAgent': ({ participant, count }) =>
    `${participant}: ECU 側キューで ${count} 件欠落`,
  'events.enabledEmpty':
    'ECU イベント（0 件）: イベント記録は有効でしたが、記録された ECU イベントは 0 件です。',
  'events.recordingDisabled':
    'ECU イベント: 記録無効（取得するには --record-events を指定して実行してください）。',
  'events.recordingUnknown':
    'ECU イベント: 未収録（このレガシータイムラインでは記録の有効／無効を判別できません）。',

  // --- 仮想時刻付き CAN フレーム
  'can.count': ({ shown, total }) =>
    shown === total ? `CAN フレーム（${total}）` : `CAN フレーム（${shown} / ${total}）`,
  'can.modeLabel': 'CAN 表示モード',
  'can.modeRaw': 'Raw CAN',
  'can.modeProtocol': 'J1939 フレーム',
  'can.tpRawNotice':
    '29-bit ID のフレーム単位表示です。複数フレームの J1939 TP 転送は生の 0xEC00 / 0xEB00 フレームとして表示されます（再構成済みメッセージは /can または .canlog クエリで確認できます）。',
  'can.excludedStd': ({ count }) =>
    `11-bit 標準フレーム ${count} 件は J1939 対象外のため除外しています（Raw CAN モードで確認できます）。`,
  'can.allNetworks': 'すべてのネットワーク',
  'can.filterNetwork': 'ネットワークで CAN フレームを絞り込み',
  'can.filterSrc': 'J1939 送信元アドレス (Src) で絞り込み',
  'can.srcPlaceholder': 'Src 0x00',
  'can.filterDestMode': 'J1939 宛先区分 (Dest) で絞り込み',
  'can.destAll': 'すべての Dest',
  'can.destSpecific': '個別 (0x00..0xFE)',
  'can.destGlobal': '0xFF (PDU1)',
  'can.destNone': 'なし (PDU2)',
  'can.filterDestAddr': 'J1939 宛先アドレス (Dest) で絞り込み',
  'can.destAddrPlaceholder': 'Dest 0x21',
  'can.filterPgn': 'J1939 PGN で絞り込み',
  'can.pgnPlaceholder': 'PGN 0xF004',
  'can.searchPlaceholder': 'ID・データを絞り込み…',
  'can.searchPlaceholderProtocol': 'PGN・SA/DA・ID・データを絞り込み…',
  'can.searchLabel': 'ID・PGN・16進データで CAN フレームを絞り込み',
  'can.visibleOnly': '表示範囲のみ',
  'can.noneMatching': '条件に合う CAN フレームがありません。',
  'can.truncated': ({ shown, total }) =>
    `一致した ${total} 件のうち先頭 ${shown} 件を表示しています。`,
  'can.showAll': ({ count }) => `すべて表示（${count}）`,
  'can.colTime': '時刻',
  'can.colDelta': 'Δt',
  'can.colNetwork': 'ネットワーク',
  'can.colBus': 'バス',
  'can.colId': 'CAN ID',
  'can.colSrc': 'Src',
  'can.colDest': 'Dest',
  'can.colPgn': 'PGN',
  'can.colDlc': 'DLC',
  'can.colData': 'データ',
  'can.flagRtr': 'RTR',
  'can.flagFd': 'FD',
  'can.pinRow': ({ at }) => `${at} にカーソルを固定`,
  'can.droppedHeading': '一部の CAN フレームが欠けています。',
  'can.droppedTimeline': ({ network, count, from, to }) =>
    `${network}: ${count} 件欠落（${from}〜${to}）`,
  'can.droppedTimelineNoRange': ({ network, count }) => `${network}: ${count} 件欠落`,
  'can.droppedUntimed': ({ network, count }) => `${network}: 仮想時刻なしの ${count} 件を除外`,
  'can.externalLogPreviewEmpty': ({ total, retained }) =>
    `インラインプレビューは 0 件です: このタイムラインは外部 .canlog に全 ${total} 件（保持 ${retained} 件）の CAN フレームを宣言していますが、この JSON 内にインラインプレビューはありません。ブラウザ単体表示では隣接ファイルの有無や内容を参照できないため、サーバー経由または CLI（vehicle_sil_control timeline can）で確認してください。`,
  'can.externalLogPreviewPartial': ({ inline, total, retained }) =>
    `インラインプレビュー表示: 外部 .canlog に宣言された全 ${total} 件（保持 ${retained} 件）のうち、この JSON 内のインライン収録分 ${inline} 件のみを表示しています。ブラウザ単体表示では隣接ファイルの有無や内容を参照できないため、全件確認はサーバー経由または CLI（vehicle_sil_control timeline can）を使用してください。`,
  'can.externalLogPreviewComplete': ({ inline, total, retained }) =>
    `インラインプレビュー表示（${inline} 件）: このタイムラインは外部 .canlog（全 ${total} 件、保持 ${retained} 件）を宣言しています。ブラウザ単体表示では JSON 内のインライン収録分のみを表示し、隣接 .canlog ファイルの有無や内容は参照しません。`,

  // --- 選択的通信フォールト
  'faults.stripLabel': 'フォールト',
  'faults.summaryCount': ({ total, applied, unapplied }) =>
    Number(unapplied) > 0
      ? `通信フォールト: ${total} 件（適用 ${applied} 件、未適用 ${unapplied} 件）`
      : `通信フォールト: ${applied} 件適用`,
  'faults.drawerCount': ({ total }) => `通信フォールト（${total}）`,
  'faults.placementSim': 'CAN バスシミュレーター',
  'faults.placementGate': 'ECU ゲート',
  'faults.dirTx': 'TX（送信）',
  'faults.dirRx': 'RX（受信）',
  'faults.dirBoth': 'TX+RX（双方向）',
  'faults.reasonScheduled': '予定終了',
  'faults.reasonCleared': '解除',
  'faults.reasonRunEnded': '実行終了',
  'faults.reasonAborted': '中断',
  'faults.unapplied': '未適用',
  'faults.unappliedNoMatch': '未適用（一致 0）',
  'faults.openEnded': ({ start }) => `${start} 〜 ∞`,
  'faults.window': ({ start, end }) => `${start} 〜 ${end}`,
  'faults.drops': ({ tx, rx }) => `TX ${tx} / RX ${rx}`,
  'faults.dropsUnmeasured': '未計測',
  'faults.dropsUnmeasuredShort': '未計測',
  'faults.dropsReadoutUnmeasured': 'ドロップ: 未計測',
  'faults.matched': ({ count }) => `一致 ${count}`,
  'faults.barAriaLabel': ({
    index,
    placement,
    network,
    target,
    direction,
    window,
    drops,
    reason,
  }) =>
    `フォールト #${index}: ${placement}、${network}、${target}、${direction}、${window}、ドロップ ${drops}、${reason}。CAN を開く。`,
  'faults.barAriaLabelPin': ({
    index,
    placement,
    network,
    target,
    direction,
    window,
    drops,
    reason,
  }) =>
    `フォールト #${index}: ${placement}、${network}、${target}、${direction}、${window}、ドロップ ${drops}、${reason}。カーソルを固定。`,
  'faults.readout': ({ placement, network, target, direction, window, drops, reason }) =>
    `${placement} · ${network} · ${target} · ${direction} · ${window} · ${drops} · ${reason}`,
  'faults.openCan': 'CAN を開く',
  'faults.openCanLabel': ({ at, index, target, network }) =>
    `CAN を開く（${at}、フォールト #${index}: ${network} の ${target}）`,
  'faults.pinRow': ({ at }) => `${at} にカーソルを固定`,
  'faults.colIndex': '#',
  'faults.colPlacement': '適用位置',
  'faults.colNetwork': 'ネットワーク',
  'faults.colTarget': '対象',
  'faults.colDirection': '方向',
  'faults.colRequested': '要求区間',
  'faults.colEffective': '実効区間',
  'faults.colEndReason': '終了理由',
  'faults.colDrops': 'ドロップ数',
  'faults.colMatched': '一致数',
  'faults.colAction': '操作',
};

export const MESSAGES: Record<BuiltinLanguage, MessageDictionary> = { en, ja };
