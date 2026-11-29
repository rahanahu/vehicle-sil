// vehicle-sil-timeline.js: the custom element <vehicle-sil-timeline>, which draws a timeline file of
// vehicle-sil (docs/gui.md, "Putting a timeline on your own screen"). Load it with <script src> or import it
// for its effect; vehicle-sil-timeline.d.ts has its types. Made by gui/timeline/build.mjs from gui/timeline/src/
// and gui/timeline/timeline.css: do not edit it, edit those and run `npm run bundle:timeline` in gui/web.
'use strict';
// prettier-ignore
(() => {
  // src/messages.ts
  var LANGUAGES = ["en", "ja"];
  var hasLine = (line) => line !== null && line !== void 0 && line !== "";
  var en = {
    // --- reading a file
    "file.named": ({ name }) => `"${name}"`,
    "file.this": "The file",
    "file.howToWrite": 'Open the file that "vehicle_sil_launch run <configuration> --scenario <scenario> --timeline <file>" wrote.',
    "read.notJson": ({ label, error, how }) => `${label} is not JSON (${error}). ${how}`,
    "read.notTimeline": ({ label, how }) => `${label} is not a timeline file: it has no "vehicle_sil_timeline" key. ${how}`,
    "read.writtenBy": ({ version }) => ` (it was written by vehicle-sil ${version})`,
    "read.otherFormat": ({ label, format, by, known }) => `${label} is timeline format ${format}${by}, and this page reads format ${known} only. Open it with the timeline page of the vehicle-sil version that wrote it.`,
    "read.otherStage": ({ label, stage }) => `${label} has stage ${stage}, and this page draws only "run" (the record of a run). Open it with the timeline page of the vehicle-sil version that wrote it.`,
    "read.noScenario": ({ label, how }) => `${label} has no "scenario" object, so it is not a whole timeline file. ${how}`,
    "read.noArray": ({ label, key, how }) => `${label} has no "${key}" array, so it is not a whole timeline file. ${how}`,
    "read.notObject": ({ label, key, index, how }) => `${label}: ${key}[${index}] is not an object, so the file cannot be read. ${how}`,
    "read.noName": ({ label, how }) => `${label}: a variable has no "name", so the file cannot be read. ${how}`,
    // --- what the page says about parts it does not draw
    "compare.and": " and ",
    "type.real": "a number",
    "type.integer": "an integer",
    "type.bool": "true or false",
    "type.enum": "the value of an item (an integer)",
    "series.what": ({ source }) => `the ${source} series`,
    "series.unknownSource": ({ what, source }) => `${what} is not drawn: this page does not know the source "${source}".`,
    "series.unknownEncoding": ({ what, encoding }) => `${what} is not drawn: this page does not know the encoding "${encoding}".`,
    "series.noPoints": ({ what }) => `${what} is not drawn: it has no "points" array.`,
    "series.noColumns": ({ what }) => `${what} is not drawn: its "columns" have no "at_ms" or "value".`,
    "series.badPoint": ({ what }) => `${what} is not drawn: a point is not [time, value].`,
    "series.wrongType": ({ count, what, words, type, value, at }) => `${count} value${count === 1 ? "" : "s"} of ${what} ${count === 1 ? "is" : "are"} not ${words}, as its type ${type} says, so ${count === 1 ? "it is" : "they are"} not drawn (the first: ${value} at ${at}).`,
    "series.rounded": ({ count, what, max }) => `${count} value${count === 1 ? "" : "s"} of ${what} ${count === 1 ? "is" : "are"} beyond ±${max}, which this page cannot hold exactly: shown rounded.`,
    "band.unknownMode": ({ step, mode }) => `the condition of step ${step} is not drawn: this page does not know the mode "${mode}".`,
    "band.unknownOp": ({ step, op }) => `the condition of step ${step} is not drawn: this page does not know "${op}".`,
    "variable.unknownType": ({ type }) => `its type "${type}" is not known to this page; the values are drawn as numbers.`,
    "write.notComputed": "not computed",
    // --- the read-out beside a lane, and the states of sent values
    "word.sent": "sent",
    "word.seen": "seen",
    "readout.missing": ({ word }) => `${word}: values dropped at the file's limits`,
    "readout.wrongType": ({ word }) => `${word}: a value that is not of the type (see the note)`,
    "readout.value": ({ word, value }) => `${word} ${value}`,
    "readout.notKnown": ({ value }) => `${value} (not known whether the ECU applied it)`,
    "readout.notAppliedLastSent": ({ value, last }) => `${value} (not applied; the ECU keeps what it had: the last value sent before is ${last}, and the file does not say whether it was applied)`,
    "readout.notApplied": ({ value, has }) => `${value} (not applied; the ECU has ${has})`,
    "readout.hasUnknown": "a value that is not known",
    "readout.hasEarlier": "its earlier value",
    // --- the writes of a failed step
    "writes.heading": ({ at }) => `Writes for ${at}`,
    "writes.explainApplied": "Applied: in the ECU, although the step failed.",
    "writes.explainNotApplied": "Not applied: the ECU refused it, or it came after the refused write in the same command, or it was not sent.",
    "writes.explainNotKnown": "Not known: no result says whether the ECU applied it.",
    "writes.pointDropped": "its point was dropped at the file's limits",
    "writes.causeAnd": ({ what }) => `the cause of the failure; ${what}`,
    "writes.notSentCause": "not sent: the cause of the failure",
    "writes.notSent": "not sent",
    "writes.cause": "the cause of the failure",
    "writes.applied": "applied",
    "writes.notApplied": "not applied",
    "writes.notKnown": "not known",
    "writes.colVariable": "Variable",
    "writes.colValue": "Value",
    "writes.colInEcu": "In the ECU",
    "writes.colCause": "Cause",
    // --- the page around the chart
    "page.title": "Scenario timeline",
    "page.titleOf": ({ name }) => `${name} - timeline`,
    "page.scenario": "Scenario",
    "page.open": "Open a file",
    "page.drop": [
      ["strong", "Drop a timeline file here"],
      ", or choose one with ",
      ["em", "Open a file"],
      "."
    ],
    "page.what": [
      "A timeline file is the JSON that ",
      ["code", "vehicle_sil_launch run <configuration> --scenario <scenario> --timeline <file>"],
      " writes. Nothing leaves this computer: the page reads the file in the browser."
    ],
    "page.showFailure": "Show the failure",
    "page.whole": "Whole run",
    "page.zoomOut": "Zoom out",
    "page.panLeft": "Pan left",
    "page.panRight": "Pan right",
    "page.unpinCursor": "Unpin cursor",
    "page.clearRef": "Clear Δt",
    "page.hint": "Drag: zoom · Shift+drag: pan · Ctrl+wheel: zoom · Click: pin cursor · Shift+click: Δt reference · Esc: unpin",
    "page.help": "Steps: a bar from start to end, a tick where the result was decided, a thin line on to a wait's limit. Shaded: the values a condition allows (green: it held; red: it did not; grey: not decided by it). Red dashed line: the failure. Grey on the right: after the end of the record. Sent values: red dashed where the ECU did not apply them, orange dotted where that is not known, and a thick grey line for the value the ECU kept where the file says that value was applied. Drag across the chart to zoom in, double-click for the whole run; hover (or focus the chart and use the arrow keys, + and - to zoom) for the values at a time.",
    "page.chartLabel": "The scenario's steps and variables over virtual time. The tables below hold the same contents.",
    "page.cannotShow": "This file cannot be shown. ",
    "page.noName": "(a scenario without a name)",
    "manual.title": "Manual run",
    "manual.titleFile": ({ file }) => `Manual run (${file})`,
    "manual.recordedTo": ({ count, to }) => `Recorded ${count} signal${count === 1 ? "" : "s"} up to ${to}`,
    "manual.recordedEventsTo": ({ count, to }) => `Recorded ${count} ECU event${count === 1 ? "" : "s"} up to ${to}`,
    "manual.recordedCanTo": ({ count, to }) => `Recorded ${count} CAN frame${count === 1 ? "" : "s"} up to ${to}`,
    "manual.recordedSummaryTo": ({ items, to }) => `Recorded ${items} up to ${to}`,
    "manual.partSignals": ({ count }) => `${count} signal${count === 1 ? "" : "s"}`,
    "manual.partEvents": ({ count }) => `${count} ECU event${count === 1 ? "" : "s"}`,
    "manual.partCan": ({ count }) => `${count} CAN frame${count === 1 ? "" : "s"}`,
    "manual.partSep": ", ",
    "manual.recordedEmptyTo": ({ to }) => `No signals or ECU events recorded up to ${to}`,
    "manual.recordedEmptyAllTo": ({ to }) => `No signals, ECU events, or CAN frames recorded up to ${to}`,
    "manual.nothingRecorded": "Manual run: no samples recorded",
    "fact.file": "timeline file",
    "fact.scenario": "scenario",
    "fact.case": "case",
    "fact.configuration": "configuration",
    "fact.variant": "variant",
    "fact.timeStep": "controller time step",
    "fact.recordedTo": "recorded to",
    "fact.recordedToAfterFailure": ({ to, tail }) => `${to} (+${tail} after failure)`,
    "fact.nothingRecorded": "nothing recorded",
    "fact.version": "vehicle-sil",
    "fact.param": "param",
    // --- statuses of steps and of the scenario (the file's words, as the GUI says them)
    "status.passed": "passed",
    "status.failed": "failed",
    "status.unfinished": "unfinished",
    "status.not_run": "not run",
    "status.skipped": "skipped",
    "status.incomplete": "incomplete",
    // --- the summary above the chart
    "failure.heading": ({ step, at }) => `Step ${step} failed at ${at}`,
    "failure.where": ({ line, file }) => hasLine(line) ? file ? `line ${line} of ${file}` : `line ${line}` : String(file || ""),
    "failure.calledFrom": "Called from:",
    "passed.heading": ({ count }) => `Passed: ${count} step${count === 1 ? "" : "s"}`,
    "passed.noSteps": "Passed (no scenario steps)",
    "passed.skipped": ({ count }) => `${count} skipped (see the table of steps).`,
    "notDecided.heading": ({ status }) => `Scenario ${status}`,
    "notDecided.notRun": "The scenario did not run, so there is nothing to draw. The findings below say why.",
    "notDecided.incomplete": "The scenario ended partway (incomplete): the run stopped before the scenario was decided. The findings below say why.",
    "notDecided.unknown": ({ status }) => `The scenario ended with status "${status}", which this page does not know. The steps and findings below show what the file says.`,
    "dropped.heading": "Points are missing. ",
    "dropped.text": "The launcher dropped older points at the limits of the file, so these values are missing (shown as a shaded box with a dashed border): ",
    "dropped.item": ({ variable, source, count, from, to }) => `${variable} (${source}): ${count} points from ${from} to ${to}`,
    "late.heading": "ECU values arrived late in this run ",
    "late.text": "(control-link-late-values). The value series of another run of the same scenario can differ.",
    "conditions.heading": "Not met",
    "conditions.was": ({ value }) => `it was ${value}`,
    "conditions.sampleOf": ({ at }) => ` (sample of ${at})`,
    "conditions.noSample": "no sample came in the interval",
    "conditions.noValue": "it had no value yet",
    "conditions.while": "; while ",
    "conditions.comparedSep": ", ",
    "conditions.comparedValue": ({ value }) => ` was ${value}`,
    "conditions.comparedNoSample": " had no sample in the interval",
    "conditions.comparedNoValue": " had no value yet",
    "conditions.rounded": ({ max }) => `Integer values beyond ±${max} are rounded by the browser; see the failure message above for exact 64-bit values.`,
    "participants.label": "Participants",
    // --- the tables below the chart
    "tables.steps": "Steps",
    "tables.lines": "Input lines",
    "tables.findings": "Findings",
    "tables.count": ({ caption, count }) => `${caption} (${count})`,
    "tables.none": "None.",
    "col.index": "#",
    "col.line": "Line",
    "col.kind": "Kind",
    "col.status": "Status",
    "col.start": "Start",
    "col.decided": "Decided",
    "col.end": "End",
    "col.step": "Step",
    "col.result": "Result",
    "col.variable": "Variable",
    "col.from": "From",
    "col.to": "To",
    "col.base": "Base",
    "col.text": "Text",
    "col.severity": "Severity",
    "col.code": "Code",
    "col.message": "Message",
    "step.expectSkipped": ({ why }) => `expect not checked: ${why}`,
    "step.showOnChart": "Show this step on the chart",
    "line.inputs": "inputs",
    "finding.codeOnly": "(code only)",
    // --- the chart
    "chart.inputs": "Inputs: what the scenario sent (and saw)",
    "chart.others": "Outputs and other variables: what the scenario saw",
    "chart.recorded": "Recorded variables",
    "chart.noMatch": ({ names, have }) => `No variable of this file matches ${names} (the variables option), so it has no lane. The file has ${have}.`,
    "chart.showing": ({ from, to, start, end }) => `Showing ${from} to ${to} of ${start} to ${end}`,
    "chart.virtualTime": "Virtual time",
    "chart.cursor": ({ at }) => `Cursor ${at}`,
    "chart.cursorPinned": ({ at }) => `Pinned ${at}`,
    "chart.cursorDelta": ({ at, delta }) => `${at} (Δt ${delta})`,
    "chart.unrecorded": "unrecorded",
    "chart.hiddenVars": ({ count }) => `Hidden (${count}):`,
    "chart.restoreVar": ({ name }) => `Show ${name} again`,
    "chart.restoreAll": "Restore all",
    "chart.steps": "Steps",
    "step.title": ({ index, kind, line, status }) => hasLine(line) ? `Step ${index} (${kind}, line ${line}): ${status}` : `Step ${index} (${kind}): ${status}`,
    "step.titleInFile": ({ index, kind, file, line, status }) => hasLine(line) ? `Step ${index} (${kind}, ${file} line ${line}): ${status}` : `Step ${index} (${kind}, ${file}): ${status}`,
    "step.times": ({ start, decided, end }) => `start ${start}, decided ${decided}, end ${end}`,
    "step.details": "Step details",
    "step.simultaneousBadge": ({ count }) => `×${count}`,
    "step.simultaneousLabel": ({ at, count }) => `${count} simultaneous events at ${at}`,
    "step.simultaneousHeading": ({ at, count }) => `${count} events at the same virtual time (${at}) — unordered; display order does not imply causal order`,
    "step.ariaLabel": ({ index, label, status, at }) => `Step ${index}: ${label} (${status}, ${at})`,
    "step.matchOnce": ({ from, to }) => `All conditions must match together at least once between ${from} and ${to}`,
    "step.matchAt": ({ from }) => `Must match at ${from}`,
    "step.matchThroughout": ({ from, to }) => `Must match throughout ${from} to ${to}`,
    "lane.range": ({ min, max }) => `${min} to ${max}`,
    "lane.ecuStep": ({ ms }) => `step ${ms}`,
    "lane.label": ({ name }) => `${name}: values over virtual time`,
    "lane.hide": ({ name }) => `Hide ${name}`,
    "lane.note": ({ text: text2 }) => `Note: ${text2}`,
    "lane.noValues": "no values recorded",
    "lane.dropped": ({ count, source, from, to }) => `${count} points of the ${source} series were dropped at the file's limits: values are missing from ${from} to ${to}`,
    "legend.sent": "sent",
    "legend.sentUpper": "sent (upper)",
    "legend.seen": "seen",
    "legend.seenLower": "seen (lower)",
    "legend.notApplied": "not applied",
    "legend.notKnown": "not known",
    "legend.held": "kept in the ECU",
    "legend.base": "base",
    "fit.toDeclared": ({ min, max }) => `Scale to declared range (${min} to ${max})`,
    "fit.toValues": ({ min, max }) => `Scale to fit values (${min} to ${max})`,
    "fit.declared": "Y: Declared",
    "fit.values": "Y: Fit",
    "line.title": ({ text: text2, where, line }) => hasLine(line) ? `${text2} (${where}, line ${line})` : `${text2} (${where})`,
    "line.titleInFile": ({ text: text2, where, file, line }) => hasLine(line) ? `${text2} (${where}, ${file} line ${line})` : `${text2} (${where}, ${file})`,
    "line.step": ({ step }) => `step ${step}`,
    "state.notApplied": "Sent, and the ECU did not apply it",
    "state.notKnown": "Sent; not known whether the ECU applied it",
    "state.held": "The value that stayed in the ECU: it was applied, and the writes after it were not",
    "state.at": ({ title, value, at }) => `${title}: ${value} at ${at}`,
    "state.fromTo": ({ title, value, from, to }) => `${title}: ${value} from ${from} to ${to}`,
    "state.from": ({ value, from }) => `${value} from ${from}`,
    "state.notAppliedSuffix": " (not applied)",
    "state.notKnownSuffix": " (not known)",
    "band.at": ({ at }) => `at ${at}`,
    "band.range": ({ from, to }) => `${from} to ${to}`,
    "band.limit": ({ limit }) => `, limit ${limit}`,
    "band.didNotHold": "did not hold",
    "band.held": "held",
    "band.stepStatus": ({ status }) => `step ${status}`,
    "band.title": ({ step, mode, compare, range, limit, result }) => `Step ${step} (${mode}): ${compare}, ${range}${limit}: ${result}`,
    "band.expect": ({ compare }) => `expect ${compare}`,
    "band.sliceRange": ({ compare, from, to }) => `${compare} (${from} to ${to})`,
    "mark.noValueAt": ({ at }) => `No value at ${at}`,
    "mark.was": ({ value, at }) => `It was ${value} (sample of ${at}): the condition did not hold`,
    "mark.comparedNoValueAt": ({ at, variable }) => `Compared variable had no value at ${at} for ${variable}`,
    "mark.comparedWas": ({ value, at, variable }) => `Compared value was ${value} (sample of ${at}) for ${variable}`,
    "mark.noValue": "no value",
    "mark.applied": "applied",
    "mark.notSent": "not sent",
    "mark.notApplied": "not applied",
    "mark.notKnownWhether": "not known whether applied",
    "mark.notKnown": "not known",
    "mark.cause": " (the cause of the failure)",
    "mark.write": ({ value, at, word, cause }) => `Write of ${value} for ${at}: ${word}${cause}`,
    "mark.label": ({ value, word }) => `${value} ${word}`,
    // --- loading (the element: src, data and token are its properties)
    "load.fileProtocol": "src works only on a page that comes from a web server, and this page was opened as a file. Give the file with the data property instead.",
    "load.notAddress": ({ src }) => `src "${src}" is not an address. Name a timeline file on this page's own server.`,
    "load.otherOrigin": ({ origin, other }) => `src must name a file on this page's own server (${origin}), and ${other} is another one, so the file was not loaded. Fetch the file yourself and give it with the data property.`,
    "load.failed": ({ url, error }) => `${url} could not be loaded (${error}). Check the address.`,
    "load.redirected": ({ url }) => `${url} answered with a redirect, and the element does not follow redirects (the token and the headers must not go to another address). Give src the address that the file is at.`,
    "load.unauthorized": "HTTP 401: the server did not accept the token. Give the element the token of the GUI server (its token property), or open this screen from the GUI server: its screens keep the token in the tab, where the element finds it.",
    // --- loading on the timeline page (timeline.html): ?src=, a file dropped or chosen
    "pageLoad.cannotRead": ({ name, error }) => `"${name}" could not be read (${error}). Choose the file again.`,
    "pageLoad.fileProtocol": "?src= works only when the page comes from a web server, and this page was opened as a file. Drop the timeline file on the page instead.",
    "pageLoad.notAddress": ({ src }) => `?src=${src} is not an address. Name the timeline file on this server, or drop the file on the page.`,
    "pageLoad.otherOrigin": ({ origin, other }) => `?src= must name a file on this page's own server (${origin}), and ${other} is another one, so the file was not loaded. Download the file and drop it on the page instead.`,
    "pageLoad.failed": ({ url, error }) => `${url} could not be loaded (${error}). Check the address, or drop the file on the page.`,
    "pageLoad.unauthorized": `HTTP 401: the GUI server did not accept this page's token. Open the timeline with a left click on the GUI's "Timeline" link (a middle click or "Open link in new tab" does not pass the token on), or add "#token=<token>" from the address the GUI server printed to the end of this page's address.`,
    "load.http": ({ status, message }) => `HTTP ${status}${message ? `: ${message}` : ""}`,
    // --- a value of an option that the element cannot use (in the browser's console)
    "warn.number": ({ name, value }) => `<vehicle-sil-timeline>: ${name}="${value}" is not a number, so it is ignored. Write a number, such as 120.`,
    "warn.range": ({ from, to }) => `<vehicle-sil-timeline>: from (${from}) is not before to (${to}), so the view does not change. Give from a smaller number than to.`,
    "warn.hide": ({ value, known }) => `<vehicle-sil-timeline>: hide has "${value}", which is not a part, so it is ignored. The parts: ${known}.`,
    "warn.theme": ({ value }) => `<vehicle-sil-timeline>: theme="${value}" is not light, dark or auto, so the colours follow the page (auto).`,
    // --- virtual-time ECU events
    "events.count": ({ shown, total }) => shown === total ? `ECU events (${total})` : `ECU events (${shown} / ${total})`,
    "events.allParticipants": "All participants",
    "events.allLevels": "All levels",
    "events.filterParticipant": "Filter ECU events by participant",
    "events.filterLevel": "Filter ECU events by level",
    "events.searchPlaceholder": "Filter events…",
    "events.searchLabel": "Filter ECU events by text",
    "events.visibleOnly": "Visible range only",
    "events.noneMatching": "No matching events.",
    "events.truncated": ({ shown, total }) => `Showing first ${shown} of ${total} matching events.`,
    "events.showAll": ({ count }) => `Show all (${count})`,
    "events.colTime": "Time",
    "events.colDelta": "Δt",
    "events.colParticipant": "Participant",
    "events.colLevel": "Level",
    "events.colText": "Event",
    "events.pinRow": ({ at }) => `Pin cursor at ${at}`,
    "events.stripLabel": "ECU events",
    "events.clusterLabel": ({ at, count }) => `${count} ECU events at ${at}`,
    "events.droppedHeading": "ECU events were dropped. ",
    "events.droppedTimeline": ({ participant, count, from, to }) => `${participant}: ${count} dropped (${from} to ${to})`,
    "events.droppedTimelineNoRange": ({ participant, count }) => `${participant}: ${count} dropped`,
    "events.droppedAgent": ({ participant, count }) => `${participant}: ${count} dropped in ECU queue`,
    // --- virtual-time CAN frames
    "can.count": ({ shown, total }) => shown === total ? `CAN frames (${total})` : `CAN frames (${shown} / ${total})`,
    "can.allNetworks": "All networks",
    "can.filterNetwork": "Filter CAN frames by network",
    "can.searchPlaceholder": "Filter ID, PGN, SA/DA, or data…",
    "can.searchLabel": "Filter CAN frames by ID, PGN, or hex data",
    "can.visibleOnly": "Visible range only",
    "can.noneMatching": "No matching CAN frames.",
    "can.truncated": ({ shown, total }) => `Showing first ${shown} of ${total} matching CAN frames.`,
    "can.showAll": ({ count }) => `Show all (${count})`,
    "can.colTime": "Time",
    "can.colDelta": "Δt",
    "can.colNetwork": "Network",
    "can.colId": "CAN ID",
    "can.colDlc": "DLC",
    "can.colData": "Data",
    "can.flagRtr": "RTR",
    "can.flagFd": "FD",
    "can.pinRow": ({ at }) => `Pin cursor at ${at}`,
    "can.droppedHeading": "CAN frames were dropped. ",
    "can.droppedTimeline": ({ network, count, from, to }) => `${network}: ${count} dropped (${from} to ${to})`,
    "can.droppedTimelineNoRange": ({ network, count }) => `${network}: ${count} dropped`,
    "can.droppedUntimed": ({ network, count }) => `${network}: ${count} untimed frame${count === 1 ? "" : "s"} dropped (no virtual timestamp)`
  };
  var ja = {
    // --- ファイルを読む
    "file.named": ({ name }) => `「${name}」`,
    "file.this": "このファイル",
    "file.howToWrite": "「vehicle_sil_launch run <構成ファイル> --scenario <シナリオ> --timeline <ファイル>」が書いたファイルを開いてください。",
    "read.notJson": ({ label, error, how }) => `${label}は JSON ではありません（${error}）。${how}`,
    "read.notTimeline": ({ label, how }) => `${label}は時間の軸のファイルではありません。キー "vehicle_sil_timeline" がありません。${how}`,
    "read.writtenBy": ({ version }) => `（vehicle-sil ${version} が書いたもの）`,
    "read.otherFormat": ({ label, format, by, known }) => `${label}は時間の軸の形の版 ${format}${by}で、このページが読むのは版 ${known} だけです。ファイルを書いた版の vehicle-sil の、時間の軸のページで開いてください。`,
    "read.otherStage": ({ label, stage }) => `${label}の stage は ${stage} で、このページが描くのは "run"（実行の記録）だけです。ファイルを書いた版の vehicle-sil の、時間の軸のページで開いてください。`,
    "read.noScenario": ({ label, how }) => `${label}にはオブジェクト "scenario" がないので、時間の軸のファイルの全体ではありません。${how}`,
    "read.noArray": ({ label, key, how }) => `${label}には配列 "${key}" がないので、時間の軸のファイルの全体ではありません。${how}`,
    "read.notObject": ({ label, key, index, how }) => `${label}: ${key}[${index}] がオブジェクトではないので、ファイルを読めません。${how}`,
    "read.noName": ({ label, how }) => `${label}: "name" のない変数があるので、ファイルを読めません。${how}`,
    // --- 描かない部分について
    "compare.and": " かつ ",
    "type.real": "数",
    "type.integer": "整数",
    "type.bool": "true か false",
    "type.enum": "項目の値（整数）",
    "series.what": ({ source }) => `系列 ${source}`,
    "series.unknownSource": ({ what, source }) => `${what}は描きません。このページは source "${source}" を知りません。`,
    "series.unknownEncoding": ({ what, encoding }) => `${what}は描きません。このページは encoding "${encoding}" を知りません。`,
    "series.noPoints": ({ what }) => `${what}は描きません。配列 "points" がありません。`,
    "series.noColumns": ({ what }) => `${what}は描きません。"columns" に "at_ms" か "value" がありません。`,
    "series.badPoint": ({ what }) => `${what}は描きません。[時刻, 値] でない点があります。`,
    "series.wrongType": ({ count, what, words, type, value, at }) => `${what}の値のうち ${count} 個は、型 ${type} が言う${words}ではないので、描きません（最初のもの: ${at} の ${value}）。`,
    "series.rounded": ({ count, what, max }) => `${what}の値のうち ${count} 個は ±${max} を超えていて、このページでは正確に持てません。丸めて出します。`,
    "band.unknownMode": ({ step, mode }) => `手順 ${step} の条件は描きません。このページは mode "${mode}" を知りません。`,
    "band.unknownOp": ({ step, op }) => `手順 ${step} の条件は描きません。このページは "${op}" を知りません。`,
    "variable.unknownType": ({ type }) => `型 "${type}" をこのページは知りません。値は数として描きます。`,
    "write.notComputed": "計算されていない",
    // --- 段の横の読み値と、送った値の状態
    "word.sent": "送った値",
    "word.seen": "見た値",
    "readout.missing": ({ word }) => `${word}: ファイルの上限で捨てた値`,
    "readout.wrongType": ({ word }) => `${word}: 型に合わない値（注記を見てください）`,
    "readout.value": ({ word, value }) => `${word} ${value}`,
    "readout.notKnown": ({ value }) => `${value}（ECU に入ったか不明）`,
    "readout.notAppliedLastSent": ({ value, last }) => `${value}（入らなかった。ECU は前の値のまま。その前に送った最後の値は ${last} で、それが入ったかはファイルにありません）`,
    "readout.notApplied": ({ value, has }) => `${value}（入らなかった。ECU の値は ${has}）`,
    "readout.hasUnknown": "わからない値",
    "readout.hasEarlier": "前の値",
    // --- 失敗した手順の書き込み
    "writes.heading": ({ at }) => `${at} の書き込み`,
    "writes.explainApplied": "入った: 手順は失敗したが、ECU に入った。",
    "writes.explainNotApplied": "入らなかった: ECU が断った、同じコマンドで断られた書き込みより後だった、または送っていない。",
    "writes.explainNotKnown": "不明: ECU に入ったかを言う結果がない。",
    "writes.pointDropped": "その点はファイルの上限で捨てた",
    "writes.causeAnd": ({ what }) => `失敗の原因。${what}`,
    "writes.notSentCause": "送っていない: 失敗の原因",
    "writes.notSent": "送っていない",
    "writes.cause": "失敗の原因",
    "writes.applied": "入った",
    "writes.notApplied": "入らなかった",
    "writes.notKnown": "不明",
    "writes.colVariable": "変数",
    "writes.colValue": "値",
    "writes.colInEcu": "ECU に",
    "writes.colCause": "原因",
    // --- 図のまわり
    "page.title": "シナリオの時間の軸",
    "page.titleOf": ({ name }) => `${name} - 時間の軸`,
    "page.scenario": "シナリオ",
    "page.open": "ファイルを開く",
    "page.drop": [
      ["strong", "時間の軸のファイルをここに落とす"],
      "か、",
      ["em", "ファイルを開く"],
      "で選びます。"
    ],
    "page.what": [
      "時間の軸のファイルは、",
      ["code", "vehicle_sil_launch run <構成ファイル> --scenario <シナリオ> --timeline <ファイル>"],
      " が書く JSON です。ページはファイルをブラウザの中で読み、このコンピューターの外に何も送りません。"
    ],
    "page.showFailure": "失敗の所",
    "page.whole": "実行の全体",
    "page.zoomOut": "縮小",
    "page.panLeft": "左へ移動",
    "page.panRight": "右へ移動",
    "page.unpinCursor": "カーソル固定を解除",
    "page.clearRef": "Δt を解除",
    "page.hint": "ドラッグ: 拡大 · Shift+ドラッグ: 移動 · Ctrl+ホイール: 拡大縮小 · クリック: カーソル固定 · Shift+クリック: Δt基準 · Esc: 解除",
    "page.help": "手順: 始まりから終わりまでの棒、結果が決まった所の縦線、待つ手順の上限までの細い線。帯: 条件が許す値（緑は成り立った、赤は成り立たなかった、灰はその条件では決まらなかった）。赤の破線: 失敗の時刻。右の灰: 記録の終わりより後。送った値: ECU に入らなかったものは赤の破線、入ったか不明なものはオレンジの点線、入ったとファイルが言う値のうち ECU に残った値は太い灰の線。図の上をドラッグすると拡大し、ダブルクリックで実行の全体に戻ります。ある時刻の値は、図の上に置くと出ます（図にフォーカスして矢印キー、+ と - で拡大と縮小）。",
    "page.chartLabel": "シナリオの手順と変数を仮想時刻で並べた図。下の表に同じ内容があります。",
    "page.cannotShow": "このファイルは表示できません。",
    "page.noName": "（名前のないシナリオ）",
    "manual.title": "手動実行",
    "manual.titleFile": ({ file }) => `手動実行（${file}）`,
    "manual.recordedTo": ({ count, to }) => `${count} 個の信号を ${to} まで記録しました`,
    "manual.recordedEventsTo": ({ count, to }) => `${count} 件の ECU イベントを ${to} まで記録しました`,
    "manual.recordedCanTo": ({ count, to }) => `${count} 件の CAN フレームを ${to} まで記録しました`,
    "manual.recordedSummaryTo": ({ items, to }) => `${items}を ${to} まで記録しました`,
    "manual.partSignals": ({ count }) => `${count} 個の信号`,
    "manual.partEvents": ({ count }) => `${count} 件の ECU イベント`,
    "manual.partCan": ({ count }) => `${count} 件の CAN フレーム`,
    "manual.partSep": "・",
    "manual.recordedEmptyTo": ({ to }) => `${to} までに記録された信号や ECU イベントはありません`,
    "manual.recordedEmptyAllTo": ({ to }) => `${to} までに記録された信号・ECU イベント・CAN フレームはありません`,
    "manual.nothingRecorded": "手動実行: 記録されたサンプルはありません",
    "fact.file": "時間の軸のファイル",
    "fact.scenario": "シナリオ",
    "fact.case": "ケース",
    "fact.configuration": "構成ファイル",
    "fact.variant": "variant",
    "fact.timeStep": "コントローラーの時間の刻み",
    "fact.recordedTo": "記録の終わり",
    "fact.recordedToAfterFailure": ({ to, tail }) => `${to}（失敗後 +${tail}）`,
    "fact.nothingRecorded": "記録なし",
    "fact.version": "vehicle-sil",
    "fact.param": "パラメーター",
    // --- 手順とシナリオの状態（GUI と同じ言い方）
    "status.passed": "通った",
    "status.failed": "失敗",
    "status.unfinished": "途中で終わった",
    "status.not_run": "動かなかった",
    "status.skipped": "飛ばした",
    "status.incomplete": "終わる前に止まった",
    // --- 図の上の要約
    "failure.heading": ({ step, at }) => `手順 ${step} が ${at} で失敗しました`,
    "failure.where": ({ line, file }) => hasLine(line) ? file ? `${file} の ${line} 行` : `${line} 行` : String(file || ""),
    "failure.calledFrom": "呼び出し元:",
    "passed.heading": ({ count }) => `通りました: ${count} 個の手順`,
    "passed.noSteps": "通りました（シナリオの手順なし）",
    "passed.skipped": ({ count }) => `${count} 個を飛ばしました（手順の表を見てください）。`,
    "notDecided.heading": ({ status }) => `シナリオ: ${status}`,
    "notDecided.notRun": "シナリオは動かなかったので、描くものがありません。理由は下の指摘にあります。",
    "notDecided.incomplete": "シナリオは途中で終わりました（incomplete）。シナリオの結果が決まる前に実行が止まりました。理由は下の指摘にあります。",
    "notDecided.unknown": ({ status }) => `シナリオは状態 "${status}" で終わりましたが、このページはこの状態を知りません。ファイルにあるものを、下の手順と指摘に出します。`,
    "dropped.heading": "点が欠けています。",
    "dropped.text": "ランチャーがファイルの上限で古い点を捨てたので、次の値が欠けています（破線の枠の、塗った箱で示します）: ",
    "dropped.item": ({ variable, source, count, from, to }) => `${variable}（${source}）: ${from} から ${to} までの ${count} 点`,
    "late.heading": "この実行では、ECU の値が遅れて届きました",
    "late.text": "（control-link-late-values）。同じシナリオの別の実行では、値の系列が違うことがあります。",
    "conditions.heading": "成り立たなかった条件",
    "conditions.was": ({ value }) => `値は ${value}`,
    "conditions.sampleOf": ({ at }) => `（${at} のサンプル）`,
    "conditions.noSample": "区間の中にサンプルが来なかった",
    "conditions.noValue": "まだ値がなかった",
    "conditions.while": "。比較対象の ",
    "conditions.comparedSep": "、",
    "conditions.comparedValue": ({ value }) => ` は ${value}`,
    "conditions.comparedNoSample": " は区間の中にサンプルが来なかった",
    "conditions.comparedNoValue": " はまだ値がなかった",
    "conditions.rounded": ({ max }) => `±${max} を超える整数はブラウザーで丸められます。正確な 64 ビット整数は上の失敗メッセージを確認してください。`,
    "participants.label": "participant",
    // --- 図の下の表
    "tables.steps": "手順",
    "tables.lines": "入力の線",
    "tables.findings": "指摘",
    "tables.count": ({ caption, count }) => `${caption}（${count}）`,
    "tables.none": "ありません。",
    "col.index": "#",
    "col.line": "行",
    "col.kind": "種類",
    "col.status": "状態",
    "col.start": "始まり",
    "col.decided": "決まった",
    "col.end": "終わり",
    "col.step": "手順",
    "col.result": "結果",
    "col.variable": "変数",
    "col.from": "から",
    "col.to": "まで",
    "col.base": "基準",
    "col.text": "文",
    "col.severity": "重さ",
    "col.code": "code",
    "col.message": "文面",
    "step.expectSkipped": ({ why }) => `expect を確かめていない: ${why}`,
    "step.showOnChart": "この手順を図で見る",
    "line.inputs": "入力",
    "finding.codeOnly": "（code だけ）",
    // --- 図
    "chart.inputs": "入力: シナリオが送った値（と見た値）",
    "chart.others": "出力とほかの変数: シナリオが見た値",
    "chart.recorded": "記録した変数",
    "chart.noMatch": ({ names, have }) => `${names} に当たる変数がこのファイルにないので（variables の設定）、そのレーンはありません。ファイルの変数: ${have}。`,
    "chart.showing": ({ from, to, start, end }) => `${start} から ${end} のうち、${from} から ${to} を表示`,
    "chart.virtualTime": "仮想時刻",
    "chart.cursor": ({ at }) => `カーソル ${at}`,
    "chart.cursorPinned": ({ at }) => `固定 ${at}`,
    "chart.cursorDelta": ({ at, delta }) => `${at}（Δt ${delta}）`,
    "chart.unrecorded": "未記録",
    "chart.hiddenVars": ({ count }) => `非表示（${count}）:`,
    "chart.restoreVar": ({ name }) => `${name} を再表示`,
    "chart.restoreAll": "すべて戻す",
    "chart.steps": "手順",
    "step.title": ({ index, kind, line, status }) => hasLine(line) ? `手順 ${index}（${kind}、${line} 行）: ${status}` : `手順 ${index}（${kind}）: ${status}`,
    "step.titleInFile": ({ index, kind, file, line, status }) => hasLine(line) ? `手順 ${index}（${kind}、${file} ${line} 行）: ${status}` : `手順 ${index}（${kind}、${file}）: ${status}`,
    "step.times": ({ start, decided, end }) => `始まり ${start}、決まった ${decided}、終わり ${end}`,
    "step.details": "手順の詳細",
    "step.simultaneousBadge": ({ count }) => `×${count}`,
    "step.simultaneousLabel": ({ at, count }) => `${at} の同時刻イベント ${count} 件`,
    "step.simultaneousHeading": ({ at, count }) => `同一仮想時刻（${at}）のイベント ${count} 件 — 順不同（表示順は因果関係を示しません）`,
    "step.ariaLabel": ({ index, label, status, at }) => `手順 ${index}: ${label}（${status}、${at}）`,
    "step.matchOnce": ({ from, to }) => `${from} から ${to} までにすべての条件が同時に成立すれば成功`,
    "step.matchAt": ({ from }) => `${from} に成立すること`,
    "step.matchThroughout": ({ from, to }) => `${from} から ${to} まで成立し続けること`,
    "lane.range": ({ min, max }) => `${min} から ${max}`,
    "lane.ecuStep": ({ ms }) => `刻み ${ms}`,
    "lane.label": ({ name }) => `${name}: 仮想時刻での値`,
    "lane.hide": ({ name }) => `${name} を隠す`,
    "lane.note": ({ text: text2 }) => `注記: ${text2}`,
    "lane.noValues": "値の記録なし",
    "lane.dropped": ({ count, source, from, to }) => `系列 ${source} の ${count} 点を、ファイルの上限で捨てました。${from} から ${to} までの値が欠けています`,
    "legend.sent": "送った値",
    "legend.sentUpper": "送った値（上）",
    "legend.seen": "見た値",
    "legend.seenLower": "見た値（下）",
    "legend.notApplied": "入らなかった",
    "legend.notKnown": "不明",
    "legend.held": "ECU に残った値",
    "legend.base": "基準",
    "fit.toDeclared": ({ min, max }) => `宣言の範囲（${min} 〜 ${max}）に切替`,
    "fit.toValues": ({ min, max }) => `値に合わせた範囲（${min} 〜 ${max}）に切替`,
    "fit.declared": "Y: 範囲",
    "fit.values": "Y: 値",
    "line.title": ({ text: text2, where, line }) => hasLine(line) ? `${text2}（${where}、${line} 行）` : `${text2}（${where}）`,
    "line.titleInFile": ({ text: text2, where, file, line }) => hasLine(line) ? `${text2}（${where}、${file} ${line} 行）` : `${text2}（${where}、${file}）`,
    "line.step": ({ step }) => `手順 ${step}`,
    "state.notApplied": "送ったが、ECU に入らなかった",
    "state.notKnown": "送ったが、ECU に入ったか不明",
    "state.held": "ECU に残った値: これは入り、その後の書き込みは入らなかった",
    "state.at": ({ title, value, at }) => `${title}: ${at} の ${value}`,
    "state.fromTo": ({ title, value, from, to }) => `${title}: ${from} から ${to} まで ${value}`,
    "state.from": ({ value, from }) => `${from} から ${value}`,
    "state.notAppliedSuffix": "（入らなかった）",
    "state.notKnownSuffix": "（不明）",
    "band.at": ({ at }) => `${at} で`,
    "band.range": ({ from, to }) => `${from} から ${to}`,
    "band.limit": ({ limit }) => `、上限 ${limit}`,
    "band.didNotHold": "成り立たなかった",
    "band.held": "成り立った",
    "band.stepStatus": ({ status }) => `手順は ${status}`,
    "band.title": ({ step, mode, compare, range, limit, result }) => `手順 ${step}（${mode}）: ${compare}、${range}${limit}: ${result}`,
    "band.expect": ({ compare }) => `expect ${compare}`,
    "band.sliceRange": ({ compare, from, to }) => `${compare}（${from} から ${to}）`,
    "mark.noValueAt": ({ at }) => `${at} に値がない`,
    "mark.was": ({ value, at }) => `値は ${value}（${at} のサンプル）: 条件は成り立たなかった`,
    "mark.comparedNoValueAt": ({ at, variable }) => `比較対象の変数は ${at} に値がなかった: ${variable} の条件`,
    "mark.comparedWas": ({ value, at, variable }) => `比較対象の値は ${value}（${at} のサンプル）: ${variable} の条件`,
    "mark.noValue": "値なし",
    "mark.applied": "入った",
    "mark.notSent": "送っていない",
    "mark.notApplied": "入らなかった",
    "mark.notKnownWhether": "入ったか不明",
    "mark.notKnown": "不明",
    "mark.cause": "（失敗の原因）",
    "mark.write": ({ value, at, word, cause }) => `${at} の ${value} の書き込み: ${word}${cause}`,
    "mark.label": ({ value, word }) => `${value} ${word}`,
    // --- 読み込み（要素: src、data、token は要素のプロパティ）
    "load.fileProtocol": "src は、Web サーバーから開いたページでだけ使えます。このページはファイルとして開いています。ファイルは data のプロパティで渡してください。",
    "load.notAddress": ({ src }) => `src の「${src}」はアドレスではありません。このページと同じサーバーの時間の軸のファイルを指してください。`,
    "load.otherOrigin": ({ origin, other }) => `src は、このページと同じサーバー（${origin}）のファイルを指す必要があります。${other} は別のサーバーなので、読みませんでした。ファイルを自分で取得して、data のプロパティで渡してください。`,
    "load.failed": ({ url, error }) => `${url} を読み込めませんでした（${error}）。アドレスを確かめてください。`,
    "load.redirected": ({ url }) => `${url} は転送で答えました。要素は転送をたどりません（トークンとヘッダーを別のアドレスへ送らないため）。src には、ファイルのあるアドレスを書いてください。`,
    "load.unauthorized": "HTTP 401: サーバーがトークンを受け付けませんでした。GUI サーバーのトークンを要素に渡すか（token のプロパティ）、この画面を GUI サーバーから開いてください。GUI サーバーの画面はトークンをタブに持ち、要素はそれを使います。",
    // --- 時間の軸のページ（timeline.html）での読み込み: ?src=、落とした・選んだファイル
    "pageLoad.cannotRead": ({ name, error }) => `「${name}」を読めませんでした（${error}）。ファイルを選び直してください。`,
    "pageLoad.fileProtocol": "?src= は、ページを Web サーバーから開いたときだけ使えます。このページはファイルとして開いています。時間の軸のファイルをページに落としてください。",
    "pageLoad.notAddress": ({ src }) => `?src=${src} はアドレスではありません。このサーバーの時間の軸のファイルを指すか、ファイルをページに落としてください。`,
    "pageLoad.otherOrigin": ({ origin, other }) => `?src= は、このページと同じサーバー（${origin}）のファイルを指す必要があります。${other} は別のサーバーなので、読みませんでした。ファイルをダウンロードして、ページに落としてください。`,
    "pageLoad.failed": ({ url, error }) => `${url} を読み込めませんでした（${error}）。アドレスを確かめるか、ファイルをページに落としてください。`,
    "pageLoad.unauthorized": "HTTP 401: GUI サーバーが、このページのトークンを受け付けませんでした。GUI の「時間の軸」のリンクを左クリックで開いてください（中ボタンや「新しいタブで開く」では、トークンが渡りません）。または、GUI サーバーが表示したアドレスの「#token=<トークン>」を、このページのアドレスの末尾に付けてください。",
    "load.http": ({ status, message }) => `HTTP ${status}${message ? `: ${message}` : ""}`,
    // --- 要素が使えない設定の値（ブラウザーのコンソールに）
    "warn.number": ({ name, value }) => `<vehicle-sil-timeline>: ${name}="${value}" は数でないので、使いません。120 のような数を書いてください。`,
    "warn.range": ({ from, to }) => `<vehicle-sil-timeline>: from（${from}）が to（${to}）より前でないので、出す範囲を変えません。from には to より小さい数を書いてください。`,
    "warn.hide": ({ value, known }) => `<vehicle-sil-timeline>: hide の「${value}」は部分の名前でないので、使いません。部分: ${known}。`,
    "warn.theme": ({ value }) => `<vehicle-sil-timeline>: theme="${value}" は light、dark、auto のどれでもないので、色はページに従います（auto）。`,
    // --- 仮想時刻付き ECU イベント
    "events.count": ({ shown, total }) => shown === total ? `ECU イベント（${total}）` : `ECU イベント（${shown} / ${total}）`,
    "events.allParticipants": "すべての participant",
    "events.allLevels": "すべてのレベル",
    "events.filterParticipant": "participant で ECU イベントを絞り込み",
    "events.filterLevel": "レベルで ECU イベントを絞り込み",
    "events.searchPlaceholder": "イベントを絞り込み…",
    "events.searchLabel": "文字で ECU イベントを絞り込み",
    "events.visibleOnly": "表示範囲のみ",
    "events.noneMatching": "条件に合うイベントがありません。",
    "events.truncated": ({ shown, total }) => `一致した ${total} 件のうち先頭 ${shown} 件を表示しています。`,
    "events.showAll": ({ count }) => `すべて表示（${count}）`,
    "events.colTime": "時刻",
    "events.colDelta": "Δt",
    "events.colParticipant": "participant",
    "events.colLevel": "レベル",
    "events.colText": "内容",
    "events.pinRow": ({ at }) => `${at} にカーソルを固定`,
    "events.stripLabel": "ECU イベント",
    "events.clusterLabel": ({ at, count }) => `${at} の ECU イベント ${count} 件`,
    "events.droppedHeading": "一部の ECU イベントが欠けています。",
    "events.droppedTimeline": ({ participant, count, from, to }) => `${participant}: ${count} 件欠落（${from}〜${to}）`,
    "events.droppedTimelineNoRange": ({ participant, count }) => `${participant}: ${count} 件欠落`,
    "events.droppedAgent": ({ participant, count }) => `${participant}: ECU 側キューで ${count} 件欠落`,
    // --- 仮想時刻付き CAN フレーム
    "can.count": ({ shown, total }) => shown === total ? `CAN フレーム（${total}）` : `CAN フレーム（${shown} / ${total}）`,
    "can.allNetworks": "すべてのネットワーク",
    "can.filterNetwork": "ネットワークで CAN フレームを絞り込み",
    "can.searchPlaceholder": "ID・PGN・SA/DA・データを絞り込み…",
    "can.searchLabel": "ID・PGN・16進データで CAN フレームを絞り込み",
    "can.visibleOnly": "表示範囲のみ",
    "can.noneMatching": "条件に合う CAN フレームがありません。",
    "can.truncated": ({ shown, total }) => `一致した ${total} 件のうち先頭 ${shown} 件を表示しています。`,
    "can.showAll": ({ count }) => `すべて表示（${count}）`,
    "can.colTime": "時刻",
    "can.colDelta": "Δt",
    "can.colNetwork": "ネットワーク",
    "can.colId": "CAN ID",
    "can.colDlc": "DLC",
    "can.colData": "データ",
    "can.flagRtr": "RTR",
    "can.flagFd": "FD",
    "can.pinRow": ({ at }) => `${at} にカーソルを固定`,
    "can.droppedHeading": "一部の CAN フレームが欠けています。",
    "can.droppedTimeline": ({ network, count, from, to }) => `${network}: ${count} 件欠落（${from}〜${to}）`,
    "can.droppedTimelineNoRange": ({ network, count }) => `${network}: ${count} 件欠落`,
    "can.droppedUntimed": ({ network, count }) => `${network}: 仮想時刻なしの ${count} 件を除外`
  };
  var MESSAGES = { en, ja };

  // src/i18n.ts
  var defaultLanguage = "en";
  function pickLanguage(search, preferred, known) {
    const asked = new URLSearchParams(search || "").get("lang");
    return chooseLanguage([asked, ...preferred || []], known);
  }
  function chooseLanguage(tags, known) {
    const have = known || LANGUAGES;
    for (const tag of tags) {
      if (typeof tag !== "string" || tag === "") continue;
      const lower = tag.toLowerCase();
      const found = have.find((k) => k.toLowerCase() === lower) ?? have.find((k) => k.toLowerCase() === lower.split("-")[0]);
      if (found) return found;
    }
    return "en";
  }
  function setLanguage(lang) {
    defaultLanguage = LANGUAGES.includes(lang) ? lang : "en";
  }
  function text(lang, key, args, more) {
    const builtin = MESSAGES;
    const sources = [more?.[lang], builtin[lang], more?.["en"], builtin["en"]];
    for (const where of sources) {
      const value = where ? where[key] : void 0;
      if (value === void 0) continue;
      return typeof value === "function" ? value(args || {}) : value;
    }
    return key;
  }
  function t(key, args) {
    return text(defaultLanguage, key, args, null);
  }
  function statusWord(status, tr = t) {
    const key = `status.${String(status)}`;
    return Object.prototype.hasOwnProperty.call(MESSAGES.en, key) ? tr(key) : String(status);
  }

  // src/context.ts
  function newState() {
    return {
      model: null,
      view: null,
      fit: /* @__PURE__ */ new Set(),
      hidden: /* @__PURE__ */ new Set(),
      hiddenVars: /* @__PURE__ */ new Set(),
      cursor: null,
      pinned: false,
      pinnedCursor: null,
      refCursor: null,
      step: null,
      eventFilter: { participant: "", level: "", query: "", visibleOnly: false, showAll: false },
      selectedEventIndex: null,
      canFilter: { network: "", query: "", visibleOnly: false, showAll: false },
      selectedCanIndex: null,
      readouts: [],
      width: 0,
      file: null
    };
  }
  function createContext(host, root) {
    const c = {
      host,
      root,
      state: newState(),
      options: {
        cursor: null,
        step: null,
        from: null,
        to: null,
        variables: null,
        compact: false,
        data: null,
        token: null,
        headers: null,
        labels: null,
        messages: null
      },
      language: "en",
      quiet: false,
      loads: 0,
      abort: null,
      input: null,
      inputName: null,
      srcName: null,
      error: null,
      warned: /* @__PURE__ */ new Set(),
      changes: /* @__PURE__ */ new Set(["source", "language"]),
      scheduled: false,
      $: (id) => root.getElementById(id),
      t: (key, args) => text(c.language, key, args, c.options.messages),
      tRaw: (key, args) => text(c.language, key, args, c.options.messages),
      statusWord: (status) => statusWord(status, c.t),
      emit: (type, detail, always) => {
        if (c.quiet && !always) return;
        c.host.dispatchEvent(
          new CustomEvent(type, { detail, bubbles: type !== "load" && type !== "error" })
        );
      }
    };
    return c;
  }

  // src/types.ts
  var FORMAT = 1;
  var KNOWN = {
    stepKind: ["set", "ramp", "wave", "dither", "expect", "wait_until"],
    stepStatus: ["passed", "failed", "unfinished", "not_run", "skipped"],
    mode: ["at", "always", "once", "during"],
    op: ["eq", "ne", "ge", "le", "gt", "lt", "near"],
    lineKind: ["set", "ramp", "wave", "dither"],
    type: ["real", "integer", "bool", "enum"],
    /** The encoding that goes with each source of a series. */
    encoding: { written: "all", sampled: "changes" }
  };
  var SVG = "http://www.w3.org/2000/svg";
  var LANE_NUMBER_HEIGHT = 76;
  var COMPACT_NUMBER_HEIGHT = 44;
  var BAND_HEIGHT = 24;
  var STRIP_HEIGHT = 16;
  var STEP_ROW = 22;
  function isObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }
  function isNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }
  function knows(list, v) {
    return typeof v === "string" && list.includes(v);
  }
  function nonEmptyString(v) {
    return typeof v === "string" && v !== "" ? v : null;
  }
  function compareTarget(c) {
    return isObject(c) ? nonEmptyString(c["variable"]) : null;
  }
  function parseNumber(v) {
    if (v === null || v === void 0 || v === "") return null;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function parseList(v) {
    if (v === null || v === void 0) return null;
    const items = (Array.isArray(v) ? v.map(String) : String(v).split(/[\s,]+/)).filter(Boolean);
    return items.length ? items : null;
  }
  function parseVarList(v) {
    if (v === null || v === void 0) return null;
    if (Array.isArray(v)) return v.map(String).filter(Boolean);
    const items = String(v).split(/[\s,]+/).filter(Boolean);
    return items.length ? items : null;
  }

  // src/dom.ts
  function h(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, val] of Object.entries(attrs || {})) {
      if (val === null || val === void 0 || val === false) continue;
      if (k === "class") e.className = String(val);
      else if (k === "text") e.textContent = String(val);
      else if (k.startsWith("on") && typeof val === "function")
        e.addEventListener(k.slice(2), val);
      else e.setAttribute(k, val === true ? "" : String(val));
    }
    const flat = (items) => {
      for (const c of items) {
        if (Array.isArray(c)) {
          flat(c);
        } else if (c !== null && c !== void 0 && c !== false) {
          e.append(typeof c === "string" ? document.createTextNode(c) : c);
        }
      }
    };
    flat(children);
    return e;
  }
  function s(tag, attrs, parent) {
    const e = document.createElementNS(SVG, tag);
    for (const [k, val] of Object.entries(attrs || {})) {
      if (val === null || val === void 0) continue;
      if (k === "text") e.textContent = String(val);
      else e.setAttribute(k, String(val));
    }
    if (parent) parent.append(e);
    return e;
  }
  function tooltip(el, text2) {
    s("title", { text: text2 }, el);
    return el;
  }
  function fill(el, value) {
    const parts = Array.isArray(value) ? value : [value];
    el.replaceChildren(
      ...parts.map((part) => Array.isArray(part) ? h(part[0], { text: part[1] }) : part)
    );
  }
  function cols(tr, ...names) {
    return names.map((name) => tr(`col.${name}`));
  }

  // src/events-can.ts
  function eventSeverityRank(level) {
    if (level === "error") return 3;
    if (level === "warning") return 2;
    return 1;
  }
  function eventSeverityClass(level) {
    if (level === "error" || level === "warning" || level === "info") return level;
    return "info";
  }
  function groupEventsByTime(events) {
    const byAt = /* @__PURE__ */ new Map();
    for (const ev of events) {
      let grp = byAt.get(ev.atMs);
      if (!grp) {
        grp = { atMs: ev.atMs, severity: eventSeverityClass(ev.level), events: [] };
        byAt.set(ev.atMs, grp);
      }
      grp.events.push(ev);
      if (eventSeverityRank(ev.level) > eventSeverityRank(grp.severity)) {
        grp.severity = eventSeverityClass(ev.level);
      }
    }
    return [...byAt.values()].sort((a, b) => a.atMs - b.atMs);
  }
  function filterEcuEvents(events, opts) {
    const participant = opts?.participant || "";
    const level = opts?.level || "";
    const query = (opts?.query || "").trim().toLowerCase();
    const visibleOnly = Boolean(opts?.visibleOnly);
    const view = opts?.view;
    return events.filter((ev) => {
      if (participant && ev.participant !== participant) return false;
      if (level && ev.level !== level) return false;
      if (visibleOnly && Array.isArray(view) && view.length === 2) {
        if (ev.atMs < view[0] - 1e-9 || ev.atMs > view[1] + 1e-9) return false;
      }
      if (query) {
        const hay = `${ev.participant} ${ev.level} ${ev.text}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }
  function decodeJ1939Id(id) {
    const u = id >>> 0 & 536870911;
    const priority = u >>> 26 & 7;
    const edp = u >>> 25 & 1;
    const dp = u >>> 24 & 1;
    const pf = u >>> 16 & 255;
    const ps = u >>> 8 & 255;
    const sa = u & 255;
    const pdu1 = pf < 240;
    const pgn = edp << 17 | dp << 16 | pf << 8 | (pdu1 ? 0 : ps);
    const da = pdu1 ? ps : 255;
    return {
      priority,
      pgn,
      pgnHex: `0x${pgn.toString(16).toUpperCase().padStart(4, "0")}`,
      sa,
      saHex: `0x${sa.toString(16).toUpperCase().padStart(2, "0")}`,
      da,
      daHex: `0x${da.toString(16).toUpperCase().padStart(2, "0")}`,
      pdu1
    };
  }
  function formatCanIdHex(id, extended) {
    const u = id >>> 0;
    return `0x${u.toString(16).toUpperCase().padStart(extended ? 8 : 3, "0")}`;
  }
  function formatCanDataHex(data) {
    if (typeof data !== "string" || data.length === 0) return "";
    const clean = data.replace(/\s+/g, "").toUpperCase();
    const bytes = [];
    for (let i = 0; i < clean.length; i += 2) {
      bytes.push(clean.slice(i, i + 2));
    }
    return bytes.join(" ");
  }
  function filterCanFrames(frames, opts) {
    const network = opts?.network || "";
    const query = (opts?.query || "").trim().toLowerCase();
    const visibleOnly = Boolean(opts?.visibleOnly);
    const view = opts?.view;
    return frames.filter((fr) => {
      if (network && fr.network !== network) return false;
      if (visibleOnly && Array.isArray(view) && view.length === 2) {
        if (fr.atMs < view[0] - 1e-9 || fr.atMs > view[1] + 1e-9) return false;
      }
      if (query) {
        const j = fr.j1939;
        const jStr = j ? `p${j.priority} pgn ${j.pgnHex} ${j.pgnHex.slice(2)} ${j.saHex}->${j.daHex} ${j.saHex}→${j.daHex}` : "";
        const flags = `${fr.rtr ? "rtr " : ""}${fr.fd ? "fd " : ""}`;
        const hay = `${fr.network} ${fr.idHex} ${fr.idHex.slice(2)} ${flags}${jStr} ${fr.data} ${fr.dataSpaced}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  // src/format.ts
  function fmtNum(v, exact) {
    if (!isNum(v)) return String(v);
    if (exact || Number.isInteger(v)) return String(v);
    const s2 = String(v);
    return s2.length <= 9 ? s2 : String(Number(v.toPrecision(6)));
  }
  function fmtMs(tVal) {
    return tVal === null || tVal === void 0 ? "-" : `${fmtNum(tVal)} ms`;
  }
  function fmtValue(v, info, exact) {
    if (v === null || v === void 0) return "null";
    if (typeof v === "boolean") return String(v);
    if (info && info.type === "enum" && Array.isArray(info.items)) {
      const item = info.items.find((i) => i && i.value === v);
      if (item) return `${item.name} (${v})`;
    }
    return fmtNum(v, exact);
  }
  function compareText(compare, info, tr = t) {
    if (!Array.isArray(compare)) return "";
    return compare.map((c) => {
      if (!isObject(c)) return "?";
      const tol = c["op"] === "near" && isNum(c["tolerance"]) ? ` ± ${fmtNum(c["tolerance"], true)}` : "";
      const rhs = compareTarget(c) ?? fmtValue(c["value"], info, true);
      return `${c["op"]} ${rhs}${tol}`;
    }).join(tr("compare.and"));
  }
  function stepFile(step, scenarioFile) {
    return isObject(step) && nonEmptyString(step["file"]) || nonEmptyString(scenarioFile) || null;
  }
  function stepDisplayLine(step) {
    if (isObject(step) && step["status"] === "failed" && isNum(step["failed_line"]) && step["failed_line"] > 0) {
      return step["failed_line"];
    }
    return isObject(step) && isNum(step["line"]) ? step["line"] : null;
  }
  function lineFile(line, scenarioFile) {
    return isObject(line) && nonEmptyString(line["file"]) || nonEmptyString(scenarioFile) || null;
  }
  function stepTitle(step, scenarioFile, tr = t) {
    const file = stepFile(step, scenarioFile);
    const args = {
      index: step.index,
      kind: step.kind,
      line: stepDisplayLine(step),
      status: statusWord(step.status, tr)
    };
    if (file && file !== scenarioFile) return tr("step.titleInFile", { ...args, file });
    return tr("step.title", args);
  }
  function lineTitle(line, scenarioFile, tr = t) {
    const file = lineFile(line, scenarioFile);
    const where = line.step === null || line.step === void 0 ? tr("line.inputs") : tr("line.step", { step: line.step });
    const args = {
      text: line.text ?? line.kind,
      where,
      line: isNum(line.line) ? line.line : null
    };
    if (file && file !== scenarioFile) return tr("line.titleInFile", { ...args, file });
    return tr("line.title", args);
  }
  function callStackFrames(callStack, scenarioFile, tr = t) {
    if (!Array.isArray(callStack)) return [];
    const fallback = nonEmptyString(scenarioFile) || "";
    return callStack.filter(isObject).map((fr) => {
      const file = nonEmptyString(fr["file"]) || fallback;
      const line = isNum(fr["line"]) ? fr["line"] : null;
      const where = file || line !== null ? tr("failure.where", { line, file }) : "";
      const name = nonEmptyString(fr["name"]);
      const params = isObject(fr["params"]) ? Object.entries(fr["params"]).map(([k, v]) => `${k} = ${fmtValue(v)}`).join(", ") : "";
      return [where, name, params].filter(Boolean).join(" · ");
    });
  }
  function isRoundedInteger(val, info) {
    return Boolean(
      info && info.type === "integer" && isNum(val) && Number.isInteger(val) && !Number.isSafeInteger(val)
    );
  }

  // src/drawers.ts
  var ECU_EVENTS_PAGE_LIMIT = 500;
  var CAN_FRAMES_PAGE_LIMIT = 500;
  function eventDeltaText(c, atMs) {
    const st = c.state;
    const base = st.refCursor !== null ? st.refCursor : st.pinned && st.pinnedCursor !== null ? st.pinnedCursor : st.cursor;
    if (base === null || !isNum(base)) return "—";
    const diff = Number((atMs - base).toPrecision(6));
    if (Math.abs(diff) < 1e-9) return "0 ms";
    return `${diff > 0 ? "+" : ""}${fmtMs(diff)}`;
  }
  function renderEcuEventsChrome(c, m, onPin) {
    const box = c.$("ecu-events");
    if (!box) return;
    if (m.events.length === 0 && m.eventsDropped.length === 0) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    const f = c.state.eventFilter;
    const participants = [...new Set(m.events.map((ev) => ev.participant).filter(Boolean))].sort();
    const levels = ["info", "warning", "error"];
    for (const ev of m.events) {
      if (ev.level && !levels.includes(ev.level)) levels.push(ev.level);
    }
    const droppedParts = [];
    for (const d of m.eventsDropped) {
      const participant = typeof d.participant === "string" && d.participant ? d.participant : "?";
      if (isNum(d.dropped) && d.dropped > 0) {
        if (isNum(d.dropped_from_ms) && isNum(d.dropped_before_ms)) {
          droppedParts.push(
            c.t("events.droppedTimeline", {
              participant,
              count: d.dropped,
              from: fmtMs(d.dropped_from_ms),
              to: fmtMs(d.dropped_before_ms)
            })
          );
        } else {
          droppedParts.push(c.t("events.droppedTimelineNoRange", { participant, count: d.dropped }));
        }
      }
      if (isNum(d.agent_dropped) && d.agent_dropped > 0) {
        droppedParts.push(c.t("events.droppedAgent", { participant, count: d.agent_dropped }));
      }
    }
    const droppedBanner = droppedParts.length ? h(
      "div",
      { class: "banner warn small", "data-testid": "events-dropped-banner" },
      h("strong", { text: c.t("events.droppedHeading") }),
      droppedParts.join("; "),
      "."
    ) : null;
    const summaryEl = h("summary", {
      id: "ecu-events-summary",
      text: c.t("events.count", { shown: m.events.length, total: m.events.length })
    });
    const participantSelect = h(
      "select",
      {
        id: "ecu-events-participant",
        "data-testid": "ecu-events-participant",
        "aria-label": c.t("events.filterParticipant"),
        onchange: (e) => {
          c.state.eventFilter.participant = e.target.value;
          c.state.eventFilter.showAll = false;
          renderEcuEventsRows(c, onPin);
        }
      },
      h("option", { value: "", text: c.t("events.allParticipants") }),
      ...participants.map((p) => h("option", { value: p, text: p }))
    );
    participantSelect.value = f.participant;
    const levelSelect = h(
      "select",
      {
        id: "ecu-events-level",
        "data-testid": "ecu-events-level",
        "aria-label": c.t("events.filterLevel"),
        onchange: (e) => {
          c.state.eventFilter.level = e.target.value;
          c.state.eventFilter.showAll = false;
          renderEcuEventsRows(c, onPin);
        }
      },
      h("option", { value: "", text: c.t("events.allLevels") }),
      ...levels.map((lv) => h("option", { value: lv, text: lv }))
    );
    levelSelect.value = f.level;
    const searchInput = h("input", {
      id: "ecu-events-search",
      type: "search",
      "data-testid": "ecu-events-search",
      "aria-label": c.t("events.searchLabel"),
      placeholder: c.t("events.searchPlaceholder"),
      oninput: (e) => {
        c.state.eventFilter.query = e.target.value;
        c.state.eventFilter.showAll = false;
        renderEcuEventsRows(c, onPin);
      }
    });
    searchInput.value = f.query;
    const visibleToggle = h("input", {
      id: "ecu-events-visible-only",
      type: "checkbox",
      "data-testid": "ecu-events-visible-only",
      checked: f.visibleOnly,
      onchange: (e) => {
        c.state.eventFilter.visibleOnly = Boolean(e.target.checked);
        c.state.eventFilter.showAll = false;
        renderEcuEventsRows(c, onPin);
      }
    });
    const controls = m.events.length > 0 ? h(
      "div",
      { class: "ecu-events-controls small", "data-testid": "ecu-events-controls" },
      participantSelect,
      levelSelect,
      searchInput,
      h(
        "label",
        { class: "ecu-events-visible-toggle" },
        visibleToggle,
        c.t("events.visibleOnly")
      )
    ) : null;
    const tableWrap = m.events.length > 0 ? h(
      "div",
      { class: "table-wrap ecu-events-wrap" },
      h(
        "table",
        { class: "ecu-events-table small", "data-testid": "ecu-events-table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", { scope: "col", text: c.t("events.colTime") }),
            h("th", { scope: "col", text: c.t("events.colDelta") }),
            h("th", { scope: "col", text: c.t("events.colParticipant") }),
            h("th", { scope: "col", text: c.t("events.colLevel") }),
            h("th", { scope: "col", text: c.t("events.colText") })
          )
        ),
        h("tbody", { id: "ecu-events-body" })
      )
    ) : null;
    const panel = h(
      "details",
      { class: "ecu-events-panel", open: true, "data-testid": "ecu-events-panel" },
      summaryEl,
      droppedBanner,
      controls,
      tableWrap,
      h("p", {
        id: "ecu-events-empty",
        class: "muted small",
        hidden: true,
        text: c.t("events.noneMatching")
      }),
      h("div", { id: "ecu-events-more", class: "ecu-events-more small", hidden: true })
    );
    box.replaceChildren(panel);
    if (m.events.length > 0) renderEcuEventsRows(c, onPin);
  }
  function renderEcuEventsRows(c, onPin) {
    const m = c.state.model;
    const tbody = c.$("ecu-events-body");
    if (!m || !tbody) return;
    const f = c.state.eventFilter;
    const matched = filterEcuEvents(m.events, {
      participant: f.participant,
      level: f.level,
      query: f.query,
      visibleOnly: f.visibleOnly,
      view: c.state.view
    });
    const summaryEl = c.$("ecu-events-summary");
    if (summaryEl) {
      summaryEl.textContent = c.t("events.count", { shown: matched.length, total: m.events.length });
    }
    const emptyEl = c.$("ecu-events-empty");
    if (emptyEl) emptyEl.hidden = matched.length > 0;
    const limit = f.showAll ? matched.length : Math.min(matched.length, ECU_EVENTS_PAGE_LIMIT);
    const slice = matched.slice(0, limit);
    const activeAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
    const rows = slice.map((ev) => {
      const lvCls = eventSeverityClass(ev.level);
      const isSelected = c.state.selectedEventIndex === ev.index;
      const isAtCursor = activeAt !== null && Math.abs(ev.atMs - activeAt) < 1e-6;
      const cls = [
        "ecu-event-row",
        isSelected ? "selected" : "",
        isAtCursor ? "active-at-cursor" : ""
      ].filter(Boolean).join(" ");
      const pinRow = () => onPin(ev.atMs, { eventIndex: ev.index });
      return h(
        "tr",
        {
          class: cls,
          "data-testid": "ecu-event-row",
          "data-event-index": ev.index,
          "data-event-at": ev.atMs,
          "aria-selected": isSelected || isAtCursor ? "true" : "false",
          tabindex: "0",
          title: c.t("events.pinRow", { at: fmtMs(ev.atMs) }),
          onclick: pinRow,
          onkeydown: (e) => {
            const ke = e;
            if (ke.key === "Enter" || ke.key === " ") {
              ke.preventDefault();
              pinRow();
            }
          }
        },
        h("td", { class: "num", text: fmtMs(ev.atMs) }),
        h("td", { class: "num ev-delta", text: eventDeltaText(c, ev.atMs) }),
        h("td", {}, h("code", { text: ev.participant })),
        h("td", {}, h("span", { class: `ev-level ev-${lvCls}`, text: ev.level })),
        h("td", { text: ev.text })
      );
    });
    tbody.replaceChildren(...rows);
    const moreEl = c.$("ecu-events-more");
    if (moreEl) {
      if (matched.length > limit) {
        moreEl.hidden = false;
        moreEl.replaceChildren(
          h("span", {
            class: "muted",
            text: c.t("events.truncated", { shown: limit, total: matched.length })
          }),
          h("button", {
            type: "button",
            class: "link",
            "data-testid": "ecu-events-show-all",
            text: c.t("events.showAll", { count: matched.length }),
            onclick: () => {
              c.state.eventFilter.showAll = true;
              renderEcuEventsRows(c, onPin);
            }
          })
        );
      } else {
        moreEl.hidden = true;
        moreEl.replaceChildren();
      }
    }
  }
  function syncEcuEventsCursor(c) {
    const tbody = c.$("ecu-events-body");
    if (!tbody || !c.state.model || c.state.model.events.length === 0) return;
    const activeAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
    for (const row of tbody.querySelectorAll("[data-event-index]")) {
      const evIdx = Number(row.getAttribute("data-event-index"));
      const evAt = Number(row.getAttribute("data-event-at"));
      const isSelected = c.state.selectedEventIndex === evIdx;
      const isAtCursor = activeAt !== null && Math.abs(evAt - activeAt) < 1e-6;
      row.classList.toggle("selected", isSelected);
      row.classList.toggle("active-at-cursor", isAtCursor);
      row.setAttribute("aria-selected", isSelected || isAtCursor ? "true" : "false");
      const deltaCell = row.querySelectorAll(".ev-delta")[0];
      if (deltaCell) deltaCell.textContent = eventDeltaText(c, evAt);
    }
  }
  function renderCanFramesChrome(c, m, onPin) {
    const box = c.$("can-frames");
    if (!box) return;
    if (m.canFrames.length === 0 && m.canDropped.length === 0) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    const f = c.state.canFilter;
    const networks = [...new Set(m.canFrames.map((fr) => fr.network).filter(Boolean))].sort();
    const droppedParts = [];
    for (const d of m.canDropped) {
      const network = typeof d.network === "string" && d.network ? d.network : "?";
      if (isNum(d.dropped) && d.dropped > 0) {
        if (isNum(d.dropped_from_ms) && isNum(d.dropped_before_ms)) {
          droppedParts.push(
            c.t("can.droppedTimeline", {
              network,
              count: d.dropped,
              from: fmtMs(d.dropped_from_ms),
              to: fmtMs(d.dropped_before_ms)
            })
          );
        } else {
          droppedParts.push(c.t("can.droppedTimelineNoRange", { network, count: d.dropped }));
        }
      }
      if (isNum(d.untimed_dropped) && d.untimed_dropped > 0) {
        droppedParts.push(c.t("can.droppedUntimed", { network, count: d.untimed_dropped }));
      }
    }
    const droppedBanner = droppedParts.length ? h(
      "div",
      { class: "banner warn small", "data-testid": "can-dropped-banner" },
      h("strong", { text: c.t("can.droppedHeading") }),
      droppedParts.join("; "),
      "."
    ) : null;
    const summaryEl = h("summary", {
      id: "can-frames-summary",
      text: c.t("can.count", { shown: m.canFrames.length, total: m.canFrames.length })
    });
    const networkSelect = h(
      "select",
      {
        id: "can-frames-network",
        "data-testid": "can-frames-network",
        "aria-label": c.t("can.filterNetwork"),
        onchange: (e) => {
          c.state.canFilter.network = e.target.value;
          c.state.canFilter.showAll = false;
          renderCanFramesRows(c, onPin);
        }
      },
      h("option", { value: "", text: c.t("can.allNetworks") }),
      ...networks.map((net) => h("option", { value: net, text: net }))
    );
    networkSelect.value = f.network;
    const searchInput = h("input", {
      id: "can-frames-search",
      type: "search",
      "data-testid": "can-frames-search",
      "aria-label": c.t("can.searchLabel"),
      placeholder: c.t("can.searchPlaceholder"),
      oninput: (e) => {
        c.state.canFilter.query = e.target.value;
        c.state.canFilter.showAll = false;
        renderCanFramesRows(c, onPin);
      }
    });
    searchInput.value = f.query;
    const visibleToggle = h("input", {
      id: "can-frames-visible-only",
      type: "checkbox",
      "data-testid": "can-frames-visible-only",
      checked: f.visibleOnly,
      onchange: (e) => {
        c.state.canFilter.visibleOnly = Boolean(e.target.checked);
        c.state.canFilter.showAll = false;
        renderCanFramesRows(c, onPin);
      }
    });
    const controls = m.canFrames.length > 0 ? h(
      "div",
      { class: "can-frames-controls small", "data-testid": "can-frames-controls" },
      networkSelect,
      searchInput,
      h("label", { class: "can-frames-visible-toggle" }, visibleToggle, c.t("can.visibleOnly"))
    ) : null;
    const tableWrap = m.canFrames.length > 0 ? h(
      "div",
      { class: "table-wrap can-frames-wrap" },
      h(
        "table",
        { class: "can-frames-table small", "data-testid": "can-frames-table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", { scope: "col", text: c.t("can.colTime") }),
            h("th", { scope: "col", text: c.t("can.colDelta") }),
            h("th", { scope: "col", text: c.t("can.colNetwork") }),
            h("th", { scope: "col", text: c.t("can.colId") }),
            h("th", { scope: "col", text: c.t("can.colDlc") }),
            h("th", { scope: "col", text: c.t("can.colData") })
          )
        ),
        h("tbody", { id: "can-frames-body" })
      )
    ) : null;
    const panel = h(
      "details",
      { class: "can-frames-panel", open: true, "data-testid": "can-frames-panel" },
      summaryEl,
      droppedBanner,
      controls,
      tableWrap,
      h("p", {
        id: "can-frames-empty",
        class: "muted small",
        hidden: true,
        text: c.t("can.noneMatching")
      }),
      h("div", { id: "can-frames-more", class: "can-frames-more small", hidden: true })
    );
    box.replaceChildren(panel);
    if (m.canFrames.length > 0) renderCanFramesRows(c, onPin);
  }
  function renderCanFramesRows(c, onPin) {
    const m = c.state.model;
    const tbody = c.$("can-frames-body");
    if (!m || !tbody) return;
    const f = c.state.canFilter;
    const matched = filterCanFrames(m.canFrames, {
      network: f.network,
      query: f.query,
      visibleOnly: f.visibleOnly,
      view: c.state.view
    });
    const summaryEl = c.$("can-frames-summary");
    if (summaryEl) {
      summaryEl.textContent = c.t("can.count", {
        shown: matched.length,
        total: m.canFrames.length
      });
    }
    const emptyEl = c.$("can-frames-empty");
    if (emptyEl) emptyEl.hidden = matched.length > 0;
    const limit = f.showAll ? matched.length : Math.min(matched.length, CAN_FRAMES_PAGE_LIMIT);
    const slice = matched.slice(0, limit);
    const pinnedAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
    const cursorAt = pinnedAt !== null ? pinnedAt : c.state.cursor;
    let nearestDist = null;
    if (cursorAt !== null && isNum(cursorAt) && slice.length > 0) {
      for (const fr of slice) {
        const d = Math.abs(fr.atMs - cursorAt);
        if (nearestDist === null || d < nearestDist) nearestDist = d;
      }
    }
    const rows = slice.map((fr) => {
      const isSelected = c.state.selectedCanIndex === fr.index;
      const isAtCursor = pinnedAt !== null && Math.abs(fr.atMs - pinnedAt) < 1e-6;
      const isNearest = nearestDist !== null && cursorAt !== null && Math.abs(Math.abs(fr.atMs - cursorAt) - nearestDist) < 1e-9;
      const cls = [
        "can-frame-row",
        isSelected ? "selected" : "",
        isAtCursor ? "active-at-cursor" : "",
        isNearest ? "nearest-to-cursor" : ""
      ].filter(Boolean).join(" ");
      const pinRow = () => onPin(fr.atMs, { canIndex: fr.index });
      const idChildren = [h("code", { text: fr.idHex })];
      if (fr.rtr) idChildren.push(h("span", { class: "can-flag", text: c.t("can.flagRtr") }));
      if (fr.fd) idChildren.push(h("span", { class: "can-flag", text: c.t("can.flagFd") }));
      if (fr.j1939) {
        const j = fr.j1939;
        idChildren.push(
          h("span", {
            class: "can-j1939 muted",
            text: `P${j.priority} PGN ${j.pgnHex} ${j.saHex}→${j.daHex}`
          })
        );
      }
      return h(
        "tr",
        {
          class: cls,
          "data-testid": "can-frame-row",
          "data-can-index": fr.index,
          "data-can-at": fr.atMs,
          "aria-selected": isSelected || isAtCursor ? "true" : "false",
          tabindex: "0",
          title: c.t("can.pinRow", { at: fmtMs(fr.atMs) }),
          onclick: pinRow,
          onkeydown: (e) => {
            const ke = e;
            if (ke.key === "Enter" || ke.key === " ") {
              ke.preventDefault();
              pinRow();
            }
          }
        },
        h("td", { class: "num", text: fmtMs(fr.atMs) }),
        h("td", { class: "num can-delta", text: eventDeltaText(c, fr.atMs) }),
        h("td", {}, h("code", { text: fr.network })),
        h("td", { class: "can-id-cell" }, ...idChildren),
        h("td", { class: "num", text: String(fr.dlc) }),
        h("td", { class: "can-data-cell" }, h("code", { text: fr.dataSpaced || "—" }))
      );
    });
    tbody.replaceChildren(...rows);
    const moreEl = c.$("can-frames-more");
    if (moreEl) {
      if (matched.length > limit) {
        moreEl.hidden = false;
        moreEl.replaceChildren(
          h("span", {
            class: "muted",
            text: c.t("can.truncated", { shown: limit, total: matched.length })
          }),
          h("button", {
            type: "button",
            class: "link",
            "data-testid": "can-frames-show-all",
            text: c.t("can.showAll", { count: matched.length }),
            onclick: () => {
              c.state.canFilter.showAll = true;
              renderCanFramesRows(c, onPin);
            }
          })
        );
      } else {
        moreEl.hidden = true;
        moreEl.replaceChildren();
      }
    }
  }
  function syncCanFramesCursor(c) {
    const tbody = c.$("can-frames-body");
    if (!tbody || !c.state.model || c.state.model.canFrames.length === 0) return;
    const pinnedAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
    const cursorAt = pinnedAt !== null ? pinnedAt : c.state.cursor;
    const rows = tbody.querySelectorAll("[data-can-index]");
    let nearestDist = null;
    if (cursorAt !== null && isNum(cursorAt)) {
      for (const row of rows) {
        const frAt = Number(row.getAttribute("data-can-at"));
        const d = Math.abs(frAt - cursorAt);
        if (nearestDist === null || d < nearestDist) nearestDist = d;
      }
    }
    for (const row of rows) {
      const frIdx = Number(row.getAttribute("data-can-index"));
      const frAt = Number(row.getAttribute("data-can-at"));
      const isSelected = c.state.selectedCanIndex === frIdx;
      const isAtCursor = pinnedAt !== null && Math.abs(frAt - pinnedAt) < 1e-6;
      const isNearest = nearestDist !== null && cursorAt !== null && Math.abs(Math.abs(frAt - cursorAt) - nearestDist) < 1e-9;
      row.classList.toggle("selected", isSelected);
      row.classList.toggle("active-at-cursor", isAtCursor);
      row.classList.toggle("nearest-to-cursor", isNearest);
      row.setAttribute("aria-selected", isSelected || isAtCursor ? "true" : "false");
      const deltaCell = row.querySelectorAll(".can-delta")[0];
      if (deltaCell) deltaCell.textContent = eventDeltaText(c, frAt);
    }
  }

  // src/layout.ts
  function makeScale(t0, t1, width) {
    const k = width / (t1 - t0 || 1);
    return { t0, t1, width, x: (tVal) => (tVal - t0) * k, t: (x) => t0 + x / k };
  }
  function initialView(model) {
    const [d0, d1] = model.domain;
    const f = model.failure;
    if (!f || !isNum(f.at)) return [d0, d1];
    const start = isNum(f.step.start_ms) ? Math.min(f.step.start_ms, f.at) : f.at;
    const right = Math.max(f.at, model.recordedTo ?? f.at);
    const span = Math.max(right - start, (d1 - d0) * 0.2, (model.timeStep ?? 1) * 4);
    const t0 = Math.max(d0, Math.min(start - span * 0.3, f.at - span * 0.8));
    const t1 = Math.min(d1, right + span * 0.15);
    return [t0, Math.max(t1, t0 + 1e-9)];
  }
  function panView(domain, currentView, deltaMs) {
    const [d0, d1] = domain;
    const [t0, t1] = currentView;
    const span = Math.min(d1 - d0, t1 - t0);
    let nt0 = t0 + deltaMs;
    let nt1 = nt0 + span;
    if (nt0 < d0) {
      nt0 = d0;
      nt1 = d0 + span;
    } else if (nt1 > d1) {
      nt1 = d1;
      nt0 = d1 - span;
    }
    return [nt0, Math.max(nt1, nt0 + 1e-9)];
  }
  function stepViewFor(model, st) {
    const from = st.start_ms;
    const failAt = st.status === "failed" ? isObject(st.failed) && isNum(st.failed.at_ms) ? st.failed.at_ms : isNum(st.at_ms) ? st.at_ms : null : null;
    if (failAt !== null) {
      const right = Math.max(failAt, model.recordedTo ?? failAt);
      const span = Math.max(
        right - Math.min(from, failAt),
        (model.domain[1] - model.domain[0]) * 0.2,
        (model.timeStep ?? 1) * 4
      );
      const t0 = Math.max(model.domain[0], Math.min(from - span * 0.3, failAt - span * 0.8));
      const t1 = Math.min(model.domain[1], right + span * 0.15);
      return [t0, Math.max(t1, t0 + 1e-9)];
    }
    const ends = [st.end_ms, st.at_ms, isObject(st.watch) ? st.watch.to_ms : null].filter(isNum);
    const to = Math.max(from, ...ends);
    const pad = Math.max((to - from) * 0.25, (model.timeStep ?? 1) * 3);
    return [Math.max(model.domain[0], from - pad), Math.min(model.domain[1], to + pad)];
  }
  function failureJumpView(model, currentView, optionsOrPreserve = true) {
    const f = model.failure;
    if (!f || !isNum(f.at)) return currentView ?? model.domain;
    const [d0, d1] = model.domain;
    const opts = isObject(optionsOrPreserve) ? optionsOrPreserve : { preserveZoom: optionsOrPreserve !== false };
    const hasLead = isNum(opts.leadMs) && opts.leadMs > 0;
    const hasTrail = isNum(opts.trailMs) && opts.trailMs >= 0;
    if (hasLead || hasTrail) {
      const lead = hasLead ? opts.leadMs : Math.max(150, opts.trailMs * 0.5);
      const trail = hasTrail ? opts.trailMs : opts.leadMs * 0.25;
      const t0 = Math.max(d0, f.at - lead);
      const t1 = Math.min(d1, f.at + trail);
      return [t0, Math.max(t1, t0 + 1e-9)];
    }
    const preserveZoom = opts.preserveZoom !== false;
    const domainSpan = d1 - d0;
    const curSpan = currentView ? currentView[1] - currentView[0] : domainSpan;
    if (preserveZoom && currentView && curSpan > 0 && curSpan < domainSpan * 0.98) {
      let t0 = f.at - curSpan * 0.8;
      let t1 = t0 + curSpan;
      if (t0 < d0) {
        t0 = d0;
        t1 = Math.min(d1, d0 + curSpan);
      } else if (t1 > d1) {
        t1 = d1;
        t0 = Math.max(d0, d1 - curSpan);
      }
      return [t0, Math.max(t1, t0 + 1e-9)];
    }
    return initialView(model);
  }
  function stepFocusView(model, st, currentView, preserveZoom = false) {
    if (!st || !isNum(st.start_ms)) return currentView ?? model.domain;
    const [d0, d1] = model.domain;
    const domainSpan = d1 - d0;
    const curSpan = currentView ? currentView[1] - currentView[0] : domainSpan;
    const target = st.status === "failed" ? isObject(st.failed) && isNum(st.failed.at_ms) ? st.failed.at_ms : isNum(st.at_ms) ? st.at_ms : st.start_ms : st.start_ms;
    if (preserveZoom && currentView && curSpan > 0) {
      const margin = curSpan * 0.02;
      const leftOk = currentView[0] <= d0 + 1e-9 ? target >= currentView[0] : target >= currentView[0] + margin;
      const rightOk = currentView[1] >= d1 - 1e-9 ? target <= currentView[1] : target <= currentView[1] - margin;
      if (leftOk && rightOk) return [currentView[0], currentView[1]];
    }
    if (st.status === "failed" && model.failure && model.failure.step.index === st.index) {
      return failureJumpView(model, currentView, preserveZoom);
    }
    if (preserveZoom && currentView && curSpan > 0 && curSpan < domainSpan * 0.98) {
      let t0 = target - curSpan * 0.5;
      let t1 = t0 + curSpan;
      if (t0 < d0) {
        t0 = d0;
        t1 = Math.min(d1, d0 + curSpan);
      } else if (t1 > d1) {
        t1 = d1;
        t0 = Math.max(d0, d1 - curSpan);
      }
      return [t0, Math.max(t1, t0 + 1e-9)];
    }
    return stepViewFor(model, st);
  }
  function estimateTextWidth(str) {
    let w = 0;
    for (const ch of String(str || "")) w += (ch.codePointAt(0) ?? 0) > 127 ? 11.5 : 6.8;
    return w;
  }
  function truncateLabel(str, maxPx) {
    const s2 = String(str || "");
    if (estimateTextWidth(s2) <= maxPx) return s2;
    const ellipsisW = 8;
    let out = "";
    let w = 0;
    for (const ch of s2) {
      const cw = (ch.codePointAt(0) ?? 0) > 127 ? 11.5 : 6.8;
      if (w + cw + ellipsisW > maxPx) break;
      out += ch;
      w += cw;
    }
    return out ? `${out}…` : "…";
  }
  function sameStartGroups(steps) {
    const byStart = /* @__PURE__ */ new Map();
    for (const st of steps || []) {
      if (!isNum(st.start_ms)) continue;
      let list = byStart.get(st.start_ms);
      if (!list) {
        list = [];
        byStart.set(st.start_ms, list);
      }
      list.push(st);
    }
    const groups = /* @__PURE__ */ new Map();
    for (const [at, list] of byStart) {
      if (list.length >= 2) groups.set(at, list);
    }
    return groups;
  }
  function layoutStepItems(steps, scale, domainEnd) {
    const items = [];
    const maxPointLabelPx = Math.min(240, Math.max(88, scale.width * 0.42));
    for (const st of steps || []) {
      if (!isNum(st.start_ms)) continue;
      const start = st.start_ms;
      let end = [st.end_ms, st.at_ms].filter(isNum).reduce((a, b) => Math.max(a, b), start);
      const open = st.status === "unfinished";
      if (open) end = domainEnd;
      const limit = isObject(st.watch) && st.watch.mode === "once" && isNum(st.watch.to_ms) && st.watch.to_ms > end ? st.watch.to_ms : null;
      if ((limit ?? end) < scale.t0 || start > scale.t1) continue;
      const stName = nonEmptyString(st.name);
      const fullLabel = stName ? `#${st.index} ${stName}` : `#${st.index} ${st.kind}`;
      const rawX0 = scale.x(start);
      const rawX1 = scale.x(end);
      const xs = Math.max(0, rawX0);
      const xe = Math.min(scale.width, scale.x(limit ?? end));
      const barW = rawX1 - rawX0;
      const point = barW < 2;
      let displayLabel = fullLabel;
      let left = false;
      let inside = false;
      let narrow = false;
      let x0;
      let x1;
      if (point || st.status === "skipped") {
        displayLabel = truncateLabel(fullLabel, maxPointLabelPx);
        const labelPx = estimateTextWidth(displayLabel) + 8;
        left = xs + 8 + labelPx > scale.width && xs - 8 - labelPx >= 0;
        x0 = left ? Math.max(0, xs - 8 - labelPx) : Math.max(0, xs - 7);
        x1 = left ? Math.min(scale.width, xs + 7) : Math.min(scale.width, xs + 8 + labelPx);
      } else {
        const visBarW = Math.min(scale.width, rawX1) - xs;
        const fullPx = estimateTextWidth(fullLabel) + 10;
        if (visBarW >= fullPx) {
          inside = true;
          x0 = xs;
          x1 = xe;
        } else if (visBarW < 42) {
          narrow = true;
          const idxLabel = `#${st.index}`;
          const idxPx = estimateTextWidth(idxLabel) + 6;
          displayLabel = idxLabel;
          if (visBarW >= idxPx) {
            inside = true;
            x0 = xs;
            x1 = Math.max(xe, xs + visBarW);
          } else {
            left = xe + 4 + idxPx > scale.width && xs - 4 - idxPx >= 0;
            x0 = left ? Math.max(0, xs - 4 - idxPx) : xs;
            x1 = left ? Math.max(xe, xs + 2) : Math.min(scale.width, xe + 4 + idxPx);
          }
        } else if (visBarW >= 68) {
          inside = true;
          displayLabel = truncateLabel(fullLabel, visBarW - 8);
          x0 = xs;
          x1 = xe;
        } else {
          displayLabel = truncateLabel(fullLabel, Math.min(180, scale.width * 0.35));
          const labelPx = estimateTextWidth(displayLabel) + 8;
          left = xe + 5 + labelPx > scale.width && xs - 5 - labelPx >= 0;
          x0 = left ? Math.max(0, xs - 5 - labelPx) : xs;
          x1 = left ? xe : Math.min(scale.width, xe + 5 + labelPx);
        }
      }
      items.push({
        st,
        start,
        end,
        limit,
        open,
        point,
        label: fullLabel,
        displayLabel,
        inside,
        narrow,
        left,
        x0,
        x1
      });
    }
    const packed = packRows(items, 8);
    return { items, rows: packed.rows, count: packed.count };
  }
  function niceTicks(t0, t1, count) {
    const span = t1 - t0;
    if (!(span > 0) || !Number.isFinite(span)) return [t0];
    const raw = span / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 5, 10].map((m) => m * mag).find((s2) => s2 >= raw) ?? 10 * mag;
    if (!(step > 0) || !Number.isFinite(step)) return [t0];
    const out = [];
    for (let tk = Math.ceil(t0 / step) * step; tk <= t1 + step * 1e-9; ) {
      out.push(Number(tk.toPrecision(12)));
      const next = tk + step;
      if (!(next > tk) || out.length >= 200) break;
      tk = next;
    }
    return out;
  }
  function packRows(items, gap) {
    const ends = [];
    const rows = items.map((it) => {
      let r = ends.findIndex((e) => e + gap <= it.x0);
      if (r < 0) {
        r = ends.length;
        ends.push(-Infinity);
      }
      ends[r] = it.x1;
      return r;
    });
    return { rows, count: Math.max(1, ends.length) };
  }
  var unapplied = (state) => state === "not-applied" || state === "not-known";
  function pointState(series, i) {
    if (series.source === "sampled") return "seen";
    const naf = series.notAppliedFrom;
    if (naf === null || i < naf) return "sent";
    const applied = series.applied ? series.applied.get(i) : void 0;
    return applied === false ? "not-applied" : applied === true ? "sent" : "not-known";
  }
  function keptValue(series, end) {
    const naf = series.notAppliedFrom;
    const n = series.t.length;
    if (naf === null || naf < 1 || naf >= n || series.beforeApplied !== true || pointState(series, naf) !== "not-applied")
      return null;
    let to = Math.max(end ?? series.t[n - 1], series.t[n - 1]);
    for (let i = naf + 1; i < n; i++) {
      if (pointState(series, i) !== "not-applied") {
        to = series.t[i];
        break;
      }
    }
    return { from: series.t[naf], to, v: series.v[naf - 1] };
  }
  function holdSegments(series, end, gap) {
    const segs = [];
    const n = series.t.length;
    const naf = series.notAppliedFrom;
    for (let i = 0; i < n; i++) {
      const from = series.t[i];
      let to = i + 1 < n ? series.t[i + 1] : Math.max(end ?? from, from);
      let state = pointState(series, i);
      if (gap) {
        if (from >= gap.from && from < gap.before) {
          to = from;
          if (!unapplied(state)) state = "alone";
        } else if (from < gap.from && to > gap.from) {
          to = gap.from;
        }
      }
      if (naf !== null && i === naf - 1) to = Math.min(to, series.t[naf]);
      segs.push({
        from,
        to,
        v: series.v[i],
        base: series.base ? series.base[i] : void 0,
        state
      });
    }
    const kept = series.source === "sampled" ? null : keptValue(series, end);
    if (kept) segs.push({ ...kept, base: void 0, state: "held" });
    return segs;
  }
  function stateBandLayout(segs, y0, height) {
    const strip = 5;
    const held = segs.filter((seg) => seg.state === "held");
    const rowHeight = held.length ? height - strip - 1 : height;
    return [
      ...held.map((seg) => ({ seg, y: y0 + height - strip, height: strip })),
      ...segs.filter((seg) => seg.state !== "held").map((seg) => ({ seg, y: y0, height: rowHeight }))
    ];
  }
  function decimate(segs, scale) {
    const visible = segs.filter((s2) => s2.to >= scale.t0 && s2.from <= scale.t1);
    if (visible.length <= 2 * Math.max(1, scale.width)) {
      return visible.map((s2) => ({ ...s2, min: s2.v, max: s2.v }));
    }
    const out = [];
    let cur = null;
    let col = null;
    for (const s2 of visible) {
      const c = Math.floor(scale.x(s2.from));
      const numeric = isNum(s2.v);
      if (cur && numeric && c === col && s2.state === cur.state && isNum(cur.v)) {
        cur.to = s2.to;
        cur.min = Math.min(cur.min, s2.v);
        cur.max = Math.max(cur.max, s2.v);
        cur.v = s2.v;
        cur.base = s2.base;
        continue;
      }
      cur = { ...s2, min: s2.v, max: s2.v };
      col = c;
      out.push(cur);
    }
    return out;
  }
  function valueAt(series, tVal, end, gap) {
    if (!series || !series.t.length || tVal < series.t[0]) return null;
    let lo = 0;
    let hi = series.t.length - 1;
    while (lo < hi) {
      const mid = lo + hi + 1 >> 1;
      if (series.t[mid] <= tVal) lo = mid;
      else hi = mid - 1;
    }
    const last = series.t[series.t.length - 1];
    const limit = series.source === "sampled" ? series.lastMs ?? end : isNum(end) ? Math.max(end, last) : end;
    if (isNum(limit) && tVal > limit) return null;
    if (gap && tVal >= gap.from && tVal < gap.before && series.t[lo] !== tVal)
      return { missing: true };
    const state = pointState(series, lo);
    if (state === "not-known") return { value: series.v[lo], state };
    if (state === "not-applied") {
      const naf = series.notAppliedFrom;
      let known = true;
      for (let i = naf; i <= lo && known; i++) known = pointState(series, i) === "not-applied";
      let kept = null;
      if (known && naf === 0) kept = { value: void 0 };
      else if (known && series.beforeApplied === true) kept = { value: series.v[naf - 1] };
      else if (known) kept = { lastSent: series.v[naf - 1] };
      return { value: series.v[lo], state, kept };
    }
    return { value: series.v[lo] };
  }
  function readoutText(source, at, info, tr = t) {
    const word = tr(`word.${source}`);
    if (at.missing) return tr("readout.missing", { word });
    if (at.value === void 0) return tr("readout.wrongType", { word });
    const value = tr("readout.value", { word, value: fmtValue(at.value, info) });
    if (at.state === "not-known") return tr("readout.notKnown", { value });
    if (at.state !== "not-applied") return value;
    if (at.kept && "lastSent" in at.kept)
      return tr("readout.notAppliedLastSent", { value, last: fmtValue(at.kept.lastSent, info) });
    const has = !at.kept ? tr("readout.hasUnknown") : at.kept.value === void 0 ? tr("readout.hasEarlier") : fmtValue(at.kept.value, info);
    return tr("readout.notApplied", { value, has });
  }
  function writeWords(f, tr = t) {
    const at = f.writes.length && f.writes[0].at !== null ? f.writes[0].at : f.at;
    const has = (applied) => f.writes.some((w) => w.applied === applied);
    const explain = [
      has(true) ? tr("writes.explainApplied") : null,
      has(false) ? tr("writes.explainNotApplied") : null,
      has(null) ? tr("writes.explainNotKnown") : null
    ].filter(Boolean).join(" ");
    const cause = (w) => {
      if (w.point === null && w.pointDropped) {
        const dropped = tr("writes.pointDropped");
        return w.cause ? tr("writes.causeAnd", { what: dropped }) : dropped;
      }
      if (w.point === null && w.applied === false)
        return w.cause ? tr("writes.notSentCause") : tr("writes.notSent");
      return w.cause ? tr("writes.cause") : "";
    };
    return { heading: tr("writes.heading", { at: fmtMs(at) }), explain, cause };
  }
  function laneRange(v, fit) {
    const info = v.info;
    if (!fit && isNum(info.min) && isNum(info.max) && info.max > info.min)
      return [info.min, info.max];
    let lo = Infinity;
    let hi = -Infinity;
    const take = (x) => {
      if (isNum(x)) {
        lo = Math.min(lo, x);
        hi = Math.max(hi, x);
      }
    };
    for (const s2 of [v.written, v.sampled]) {
      if (!s2) continue;
      s2.v.forEach(take);
      if (s2.base) s2.base.forEach(take);
    }
    for (const b of v.bands) {
      if (Array.isArray(b.slices) && b.slices.length) {
        for (const sl of b.slices) {
          if (sl.discrete) continue;
          take(sl.lo);
          take(sl.hi);
          if (Array.isArray(sl.excluded)) sl.excluded.forEach(take);
          if (Array.isArray(sl.resolved)) {
            for (const r of sl.resolved) take(r.value);
          }
        }
      }
      for (const c of b.compare) {
        take(c.value);
        if (c.op === "near" && isNum(c.value) && isNum(c.tolerance)) {
          take(c.value - c.tolerance);
          take(c.value + c.tolerance);
        }
      }
    }
    for (const m of v.marks) take(m.value);
    if (lo === Infinity) return [0, 1];
    if (lo === hi) {
      const d = Math.abs(lo) * 0.1 || 1;
      return [lo - d, hi + d];
    }
    const pad = (hi - lo) * 0.08;
    return [lo - pad, hi + pad];
  }
  function defaultFit(v) {
    const info = v.info;
    if (!(isNum(info.min) && isNum(info.max) && info.max > info.min)) return true;
    const [lo, hi] = laneRange(v, true);
    return hi - lo < (info.max - info.min) / 5;
  }
  function mergeEqual(segs) {
    const out = [];
    for (const seg of segs) {
      const prev = out[out.length - 1];
      if (prev && prev.state === seg.state && prev.v === seg.v && prev.to === seg.from && seg.state !== "alone") {
        prev.to = seg.to;
      } else {
        out.push({ ...seg });
      }
    }
    return out;
  }
  function laneKind(v) {
    if (v.info.type === "bool") return "bool";
    if (v.info.type === "enum") return "enum";
    return "number";
  }

  // src/summary-tables.ts
  function statusClass(st) {
    return knows(KNOWN.stepStatus, st) || st === "incomplete" ? String(st) : "unknown";
  }
  function appliedIcon(applied) {
    return h("span", {
      class: "icon",
      "aria-hidden": "true",
      text: applied === true ? "✓" : applied === false ? "✗" : "?"
    });
  }
  function renderHeader(c, m) {
    const tl = m.tl;
    const sc = isObject(tl.scenario) ? tl.scenario : null;
    const configFile = nonEmptyString(tl.file);
    const titleEl = c.$("title");
    if (titleEl) {
      titleEl.textContent = m.isManual ? configFile ? c.t("manual.titleFile", { file: configFile }) : c.t("manual.title") : m.name ?? c.t("page.noName");
    }
    const status = m.isManual ? null : h("span", {
      class: `badge st-${statusClass(m.status)}`,
      title: String(m.status),
      text: c.statusWord(m.status)
    });
    const facts = [
      ["fact.file", c.state.file],
      ["fact.scenario", sc ? sc.file : null],
      ["fact.case", sc ? nonEmptyString(sc.case) : null],
      ["fact.configuration", tl.file],
      ["fact.variant", tl.variant],
      ["fact.timeStep", m.timeStep !== null ? fmtMs(m.timeStep) : null],
      [
        "fact.recordedTo",
        m.recordedTo !== null ? m.failure && isNum(m.failure.at) && m.recordedTo > m.failure.at ? c.t("fact.recordedToAfterFailure", {
          to: fmtMs(m.recordedTo),
          tail: fmtMs(m.recordedTo - m.failure.at)
        }) : fmtMs(m.recordedTo) : c.t("fact.nothingRecorded")
      ],
      ["fact.version", tl.vehicle_sil]
    ].filter(([, v]) => v !== null && v !== void 0);
    const params = Array.isArray(tl.params) ? tl.params.filter((p) => isObject(p)) : [];
    const items = [];
    if (status) items.push(status);
    items.push(
      ...facts.map(
        ([k, v]) => h("span", { class: "fact" }, h("span", { class: "muted", text: `${c.t(k)} ` }), String(v))
      ),
      ...params.map(
        (p) => h(
          "span",
          { class: "fact" },
          h("span", { class: "muted", text: `${c.t("fact.param")} ` }),
          `${p.name} = ${fmtValue(p.value)}`,
          h("span", { class: "muted", text: ` (${p.from})` })
        )
      )
    );
    c.$("facts")?.replaceChildren(...items);
  }
  function renderConditions(c, f, m) {
    let anyRounded = false;
    const rawFailed = isObject(f.step?.failed) && Array.isArray(f.step.failed.conditions) ? f.step.failed.conditions.filter(isObject) : [];
    const watchConds = isObject(f.step?.watch) && Array.isArray(f.step.watch.conditions) ? f.step.watch.conditions : [];
    const items = f.conditions.map((cond, idx) => {
      const what = `${cond.variable ?? "?"} ${cond.compare ?? ""}`.trim();
      const lhsInfo = m && cond.variable ? m.byName.get(cond.variable)?.info : null;
      if (isRoundedInteger(cond.value, lhsInfo)) anyRounded = true;
      const fc = rawFailed[idx];
      const wc = isObject(fc) ? watchConds[fc.condition] : null;
      if (isObject(wc) && Array.isArray(wc.compare)) {
        for (const comp of wc.compare) {
          if (isObject(comp) && (isRoundedInteger(comp.value, lhsInfo) || isRoundedInteger(comp.tolerance, lhsInfo))) {
            anyRounded = true;
          }
        }
      }
      let got;
      if (cond.valueText !== null)
        got = c.t("conditions.was", { value: cond.valueText }) + (cond.sampleMs !== null ? c.t("conditions.sampleOf", { at: fmtMs(cond.sampleMs) }) : "");
      else if (cond.mode === "during") got = c.t("conditions.noSample");
      else got = c.t("conditions.noValue");
      const parts = [h("code", { text: what }), `: ${got}`];
      if (Array.isArray(cond.compared) && cond.compared.length) {
        parts.push(c.t("conditions.while"));
        cond.compared.forEach((rhs, i) => {
          if (i > 0) parts.push(c.t("conditions.comparedSep"));
          const rhsInfo = m && rhs.variable ? m.byName.get(rhs.variable)?.info : null;
          if (isRoundedInteger(rhs.value, rhsInfo)) anyRounded = true;
          parts.push(h("code", { text: rhs.variable ?? "?" }));
          if (rhs.valueText !== null) {
            parts.push(
              c.t("conditions.comparedValue", { value: rhs.valueText }) + (rhs.sampleMs !== null ? c.t("conditions.sampleOf", { at: fmtMs(rhs.sampleMs) }) : "")
            );
          } else if (cond.mode === "during") {
            parts.push(c.t("conditions.comparedNoSample"));
          } else {
            parts.push(c.t("conditions.comparedNoValue"));
          }
        });
      }
      return h("li", {}, ...parts);
    });
    return h(
      "div",
      {},
      h("h4", { text: c.t("conditions.heading") }),
      h("ul", { "data-testid": "failed-conditions" }, ...items),
      anyRounded ? h("p", {
        class: "note small",
        "data-testid": "conditions-rounded-note",
        text: c.t("conditions.rounded", { max: Number.MAX_SAFE_INTEGER })
      }) : null
    );
  }
  function renderWrites(c, f) {
    const words = writeWords(f, c.t);
    const label = (w) => w.applied === true ? c.t("writes.applied") : w.applied === false ? c.t("writes.notApplied") : c.t("writes.notKnown");
    return h(
      "div",
      {},
      h("h4", { text: words.heading }),
      h("p", { class: "muted small", "data-testid": "failed-writes-explained" }, words.explain),
      h(
        "table",
        { class: "writes", "data-testid": "failed-writes" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            ...["writes.colVariable", "writes.colValue", "writes.colInEcu", "writes.colCause"].map(
              (x) => h("th", { scope: "col", text: c.t(x) })
            )
          )
        ),
        h(
          "tbody",
          {},
          ...f.writes.map(
            (w) => h(
              "tr",
              { class: w.cause ? "cause" : null },
              h("td", {}, h("code", { text: w.variable })),
              h("td", { text: w.valueText }),
              h(
                "td",
                { class: `applied-${String(w.applied)}` },
                appliedIcon(w.applied),
                ` ${label(w)}`
              ),
              h("td", { text: words.cause(w) })
            )
          )
        )
      )
    );
  }
  function renderSummary(c, m) {
    const box = c.$("summary");
    if (!box) return;
    const parts = [];
    const f = m.failure;
    if (f) {
      const step = f.step;
      const stepName = nonEmptyString(step.name);
      const scFile = m.tl.scenario?.file ?? null;
      const failFile = stepFile(step, scFile) || "";
      const failLine = stepDisplayLine(step);
      const failWhere = failFile || failLine !== null ? c.t("failure.where", { line: failLine, file: failFile }) : null;
      const where = [step.kind, stepName, failWhere, f.code].filter(Boolean).join(" · ");
      const frames = callStackFrames(step.call_stack, scFile, c.t);
      parts.push(
        h(
          "div",
          { class: "banner bad", "data-testid": "failure" },
          h("h3", { text: c.t("failure.heading", { step: step.index, at: fmtMs(f.at) }) }),
          h("p", { class: "muted small", text: `${where} · ${step.text}` }),
          frames.length ? h(
            "p",
            { class: "muted small", "data-testid": "failure-call-stack" },
            `${c.t("failure.calledFrom")} ${frames.join(" → ")}`
          ) : null,
          f.message ? h("p", { class: "message", "data-testid": "failure-message", text: f.message }) : null,
          f.conditions.length ? renderConditions(c, f, m) : null,
          f.writes.length ? renderWrites(c, f) : null
        )
      );
    } else if (m.isManual) {
      let heading;
      if (m.recordedTo === null) {
        heading = c.t("manual.nothingRecorded");
      } else {
        const to = fmtMs(m.recordedTo);
        const hasVars = m.vars.length > 0;
        const hasEvents = m.events.length > 0;
        const hasCan = m.canFrames.length > 0;
        const streamCount = (hasVars ? 1 : 0) + (hasEvents ? 1 : 0) + (hasCan ? 1 : 0);
        if (streamCount === 0) {
          heading = Array.isArray(m.tl.can_frames) ? c.t("manual.recordedEmptyAllTo", { to }) : c.t("manual.recordedEmptyTo", { to });
        } else if (streamCount === 1) {
          if (hasVars) heading = c.t("manual.recordedTo", { count: m.vars.length, to });
          else if (hasEvents)
            heading = c.t("manual.recordedEventsTo", { count: m.events.length, to });
          else heading = c.t("manual.recordedCanTo", { count: m.canFrames.length, to });
        } else {
          const items = [];
          if (hasVars) items.push(c.t("manual.partSignals", { count: m.vars.length }));
          if (hasEvents) items.push(c.t("manual.partEvents", { count: m.events.length }));
          if (hasCan) items.push(c.t("manual.partCan", { count: m.canFrames.length }));
          heading = c.t("manual.recordedSummaryTo", {
            items: items.join(c.t("manual.partSep")),
            to
          });
        }
      }
      parts.push(
        h(
          "div",
          { class: "banner", "data-testid": "manual-summary" },
          h("h3", { text: heading }),
          ...m.findings.filter((x) => x.severity === "error" && typeof x.message === "string").map((x) => h("p", { class: "message", text: `${x.code}: ${x.message}` }))
        )
      );
    } else if (m.status === "passed") {
      const n = m.steps.length;
      const skipped = m.steps.filter((x) => x.status === "skipped").length;
      parts.push(
        h(
          "div",
          { class: "banner ok", "data-testid": "passed" },
          h("h3", { text: n === 0 ? c.t("passed.noSteps") : c.t("passed.heading", { count: n }) }),
          skipped ? h("p", { text: c.t("passed.skipped", { count: skipped }) }) : null
        )
      );
    } else {
      const msgText = m.status === "not_run" ? c.t("notDecided.notRun") : m.status === "incomplete" ? c.t("notDecided.incomplete") : c.t("notDecided.unknown", { status: m.status });
      parts.push(
        h(
          "div",
          { class: "banner warn", "data-testid": "not-decided" },
          h("h3", { text: c.t("notDecided.heading", { status: c.statusWord(m.status) }) }),
          h("p", { text: msgText }),
          ...m.findings.filter((x) => x.severity === "error" && typeof x.message === "string").map((x) => h("p", { class: "message", text: `${x.code}: ${x.message}` }))
        )
      );
    }
    if (m.dropped.length) {
      parts.push(
        h(
          "div",
          { class: "banner warn small" },
          h("strong", { text: c.t("dropped.heading") }),
          c.t("dropped.text"),
          m.dropped.map(
            (d) => c.t("dropped.item", {
              variable: d.variable,
              source: d.source,
              count: d.dropped,
              from: fmtMs(d.dropped_from_ms),
              to: fmtMs(d.dropped_before_ms)
            })
          ).join("; "),
          "."
        )
      );
    }
    if (m.late) {
      parts.push(
        h(
          "div",
          { class: "banner warn small" },
          h("strong", { text: c.t("late.heading") }),
          c.t("late.text")
        )
      );
    }
    box.replaceChildren(...parts);
  }
  function renderParticipants(c, m, onRedraw) {
    const names = [...new Set(m.vars.map((v) => v.participant))];
    const box = c.$("participants");
    if (!box) return;
    if (names.length < 2 || c.options.variables !== null) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    box.replaceChildren(
      h("span", { class: "muted", text: `${c.t("participants.label")} ` }),
      ...names.map(
        (p) => h(
          "label",
          { class: "chip" },
          h("input", {
            type: "checkbox",
            checked: !c.state.hidden.has(p),
            onchange: (e) => {
              const target = e.target;
              if (target.checked) c.state.hidden.delete(p);
              else c.state.hidden.add(p);
              onRedraw();
            }
          }),
          ` ${p}`
        )
      )
    );
  }
  function renderTables(c, m, onShowStep) {
    const scFile = m.tl.scenario?.file ?? null;
    const stepRows = m.steps.map((st) => {
      const result = st.message ?? (typeof st.expect_skipped === "string" ? c.t("step.expectSkipped", { why: st.expect_skipped }) : "");
      const canShow = isNum(st.start_ms);
      const stFile = nonEmptyString(st.file);
      const stLineNum = stepDisplayLine(st);
      const stLine = stLineNum !== null ? String(stLineNum) : "";
      const lineCell = stFile && stFile !== scFile ? stLine ? `${stFile}:${stLine}` : stFile : stLine;
      const stName = nonEmptyString(st.name);
      const stFrames = callStackFrames(st.call_stack, scFile, c.t);
      return h(
        "tr",
        {
          class: [st.status === "failed" ? "failed-row" : "", st.index === c.state.step ? "selected" : ""].filter(Boolean).join(" ") || null,
          "data-step": st.index
        },
        h(
          "td",
          {},
          canShow ? h("button", {
            type: "button",
            class: "link",
            title: c.t("step.showOnChart"),
            onclick: () => onShowStep(st, true),
            text: `#${st.index}`
          }) : `#${st.index}`
        ),
        h("td", { text: lineCell }),
        h("td", { text: String(st.kind) }),
        h(
          "td",
          {},
          h("span", {
            class: `badge st-${statusClass(st.status)}`,
            title: String(st.status),
            text: c.statusWord(st.status)
          })
        ),
        h("td", { class: "num", text: fmtMs(st.start_ms) }),
        h("td", { class: "num", text: fmtMs(st.at_ms) }),
        h("td", { class: "num", text: fmtMs(st.end_ms) }),
        h(
          "td",
          {},
          stName ? h("strong", { text: `${stName} · ` }) : null,
          String(st.text ?? ""),
          stFrames.length ? h("div", {
            class: "muted small",
            text: `${c.t("failure.calledFrom")} ${stFrames.join(" → ")}`
          }) : null
        ),
        h("td", { text: result })
      );
    });
    const lineRows = m.lines.map(
      (l) => h(
        "tr",
        {},
        h("td", { text: String(l.index) }),
        h("td", {}, h("code", { text: String(l.variable) })),
        h("td", { text: String(l.kind) }),
        h("td", {
          text: l.step === null || l.step === void 0 ? c.t("line.inputs") : `#${l.step}`
        }),
        h("td", { class: "num", text: fmtMs(l.from_ms) }),
        h("td", { class: "num", text: fmtMs(l.to_ms) }),
        h("td", {
          text: l.base === null || l.base === void 0 ? "" : `${fmtValue(l.base, m.byName.get(l.variable)?.info, true)} (${l.base_source})`
        }),
        h("td", { text: String(l.text ?? "") })
      )
    );
    const findingRows = m.findings.map((x) => {
      const fFile = nonEmptyString(x.file);
      const fLine = x.line === null || x.line === void 0 ? "" : String(x.line);
      const fWhere = fFile && fFile !== scFile ? fLine ? `${fFile}:${fLine}` : fFile : fLine;
      return h(
        "tr",
        {},
        h("td", { text: String(x.severity ?? "") }),
        h("td", {}, h("code", { text: String(x.code) })),
        h("td", { text: fWhere }),
        h("td", { text: String(x.message ?? c.t("finding.codeOnly")) })
      );
    });
    const table = (caption, heads, rows, testid) => h(
      "details",
      { open: true },
      h("summary", { text: c.t("tables.count", { caption, count: rows.length }) }),
      rows.length ? h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { "data-testid": testid },
          h("thead", {}, h("tr", {}, ...heads.map((x) => h("th", { scope: "col", text: x })))),
          h("tbody", {}, ...rows)
        )
      ) : h("p", { class: "muted", text: c.t("tables.none") })
    );
    const tablesEl = c.$("tables");
    if (!tablesEl) return;
    if (m.isManual) {
      const children = [];
      if (findingRows.length > 0) {
        children.push(
          table(
            c.t("tables.findings"),
            cols(c.t, "severity", "code", "line", "message"),
            findingRows,
            "findings-table"
          )
        );
      }
      tablesEl.replaceChildren(...children);
      return;
    }
    tablesEl.replaceChildren(
      table(
        c.t("tables.steps"),
        cols(c.t, "index", "line", "kind", "status", "start", "decided", "end", "step", "result"),
        stepRows,
        "steps-table"
      ),
      table(
        c.t("tables.lines"),
        cols(c.t, "index", "variable", "kind", "step", "from", "to", "base", "text"),
        lineRows,
        "lines-table"
      ),
      table(
        c.t("tables.findings"),
        cols(c.t, "severity", "code", "line", "message"),
        findingRows,
        "findings-table"
      )
    );
  }

  // src/waveform-svg.ts
  function plotWidth(c) {
    const chart = c.$("chart");
    const clientWidth = chart ? chart.clientWidth : 0;
    const compact = c.options.compact;
    const head = compact ? clientWidth >= 720 ? 196 : clientWidth >= 480 ? 132 : 0 : clientWidth >= 720 ? 220 : 0;
    return Math.max(compact ? 100 : 160, clientWidth - head - 2);
  }
  function lanesToDraw(c, m) {
    const wanted = c.options.variables;
    const visible = (v) => !c.state.hidden.has(v.participant) && (wanted !== null || !c.state.hiddenVars.has(v.name));
    if (wanted === null) {
      const inputs = m.inputs.filter(visible);
      return { inputs, others: m.others.filter(visible), groups: true, missing: [] };
    }
    if (wanted.length === 0) {
      return { inputs: [], others: [], groups: false, missing: [] };
    }
    const every = [...m.inputs, ...m.others];
    const all = every.filter(visible);
    const chosen = [];
    const missing = [];
    for (const pattern of wanted) {
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : null;
      const matches = (v) => prefix !== null ? v.name.startsWith(prefix) : v.name === pattern;
      if (!every.some(matches)) missing.push(pattern);
      for (const v of all) {
        if (!chosen.includes(v) && matches(v)) chosen.push(v);
      }
    }
    return { inputs: chosen, others: [], groups: false, missing };
  }
  function renderHiddenVars(c, onRedraw) {
    const box = c.$("hidden-vars");
    if (!box) return;
    if (c.options.variables !== null || c.state.hiddenVars.size === 0) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const names = [...c.state.hiddenVars];
    box.hidden = false;
    box.replaceChildren(
      h("span", { class: "muted small", text: c.t("chart.hiddenVars", { count: names.length }) }),
      ...names.map(
        (name) => h("button", {
          type: "button",
          class: "restore-chip",
          title: c.t("chart.restoreVar", { name }),
          onclick: () => {
            c.state.hiddenVars.delete(name);
            onRedraw();
          },
          text: `${name} ↺`
        })
      ),
      h("button", {
        type: "button",
        class: "link small",
        onclick: () => {
          c.state.hiddenVars.clear();
          onRedraw();
        },
        text: c.t("chart.restoreAll")
      })
    );
  }
  function laneShell(head, height, scale, cls) {
    const svg = s("svg", {
      class: "plot",
      width: scale.width,
      height,
      viewBox: `0 0 ${scale.width} ${height}`,
      role: "img"
    });
    const lane = h(
      "div",
      { class: `lane ${cls || ""}` },
      h("div", { class: "lane-head" }, head),
      h("div", { class: "lane-plot" }, svg)
    );
    return { lane, svg };
  }
  function commonBack(svg, m, scale, height) {
    if (m.recordedTo !== null && m.recordedTo < scale.t1) {
      const x = Math.max(0, scale.x(m.recordedTo));
      s("rect", { class: "unrecorded", x, y: 0, width: scale.width - x, height }, svg);
    }
    if (m.recordedTo === null)
      s("rect", { class: "unrecorded", x: 0, y: 0, width: scale.width, height }, svg);
  }
  function commonFront(svg, m, scale, height) {
    if (m.failure && isNum(m.failure.at) && m.failure.at >= scale.t0 && m.failure.at <= scale.t1) {
      const x = scale.x(m.failure.at);
      s("line", { class: "fail-line", x1: x, x2: x, y1: 0, y2: height }, svg);
    }
  }
  function axisLane(c, m, scale) {
    const height = 22;
    const { lane, svg } = laneShell(
      h("span", {
        class: "muted small",
        id: "cursor-time",
        "aria-live": "polite",
        text: c.t("chart.virtualTime")
      }),
      height,
      scale,
      "axis"
    );
    commonBack(svg, m, scale, height);
    const ticks = niceTicks(scale.t0, scale.t1, Math.max(2, Math.floor(scale.width / 90)));
    const tickBoxes = [];
    let lastTickRight = -Infinity;
    for (const tk of ticks) {
      const x = scale.x(tk);
      const label = fmtMs(tk);
      const lw = estimateTextWidth(label);
      s("line", { class: "tick", x1: x, x2: x, y1: height - 6, y2: height }, svg);
      if (x + 3 + lw <= scale.width - 2) {
        if (x + 3 >= lastTickRight + 4) {
          tickBoxes.push([x + 3, x + 3 + lw]);
          lastTickRight = x + 3 + lw;
          s("text", { class: "tick-label", x: x + 3, y: height - 8, text: label }, svg);
        }
      } else if (x - 4 - lw >= Math.max(2, lastTickRight + 4)) {
        tickBoxes.push([x - 4 - lw, x - 4]);
        lastTickRight = x - 4;
        s(
          "text",
          { class: "tick-label", x: x - 4, y: height - 8, "text-anchor": "end", text: label },
          svg
        );
      }
    }
    if (m.recordedTo !== null && m.recordedTo < scale.t1) {
      const ux = Math.max(0, scale.x(m.recordedTo));
      const label = c.t("chart.unrecorded");
      const lw = estimateTextWidth(label) + 8;
      if (scale.width - ux >= lw + 8) {
        const overlaps = (a, b) => tickBoxes.some(([t0, t1]) => a < t1 + 4 && b > t0 - 4);
        const leftX = ux + 6;
        const rightX = scale.width - 6;
        if (!overlaps(leftX, leftX + lw)) {
          s("text", { class: "unrecorded-label", x: leftX, y: height - 8, text: label }, svg);
        } else if (!overlaps(rightX - lw, rightX)) {
          s(
            "text",
            {
              class: "unrecorded-label",
              x: rightX,
              y: height - 8,
              "text-anchor": "end",
              text: label
            },
            svg
          );
        }
      }
    }
    return lane;
  }
  function stepLane(c, m, scale, callbacks) {
    const { items, rows, count } = layoutStepItems(m.steps, scale, m.domain[1]);
    const simGroups = m.simGroups ?? sameStartGroups(m.steps);
    const visibleClusters = [];
    for (const [at, list] of simGroups) {
      if (at >= scale.t0 && at <= scale.t1) visibleClusters.push({ at, steps: list });
    }
    visibleClusters.sort((a, b) => a.at - b.at);
    const clusterBadgeBoxes = visibleClusters.map((cl) => {
      const x = scale.x(cl.at);
      const badge = c.t("step.simultaneousBadge", { count: cl.steps.length });
      const bw = Math.max(22, estimateTextWidth(badge) + 8);
      const bx = Math.min(Math.max(2, x - bw / 2), Math.max(2, scale.width - bw - 2));
      return { cl, x, badge, bw, bx, x0: bx, x1: bx + bw };
    });
    const packedClusters = clusterBadgeBoxes.length ? packRows(clusterBadgeBoxes, 4) : { rows: [], count: 0 };
    const clusterRowH = 18;
    const clusterH = clusterBadgeBoxes.length ? packedClusters.count * clusterRowH + 2 : 0;
    const height = clusterH + count * STEP_ROW + 6;
    const head = h(
      "div",
      {},
      h("strong", { text: c.t("chart.steps") }),
      h("div", { class: "readout small", id: "cursor-steps" })
    );
    const { lane, svg } = laneShell(head, height, scale, "steps");
    commonBack(svg, m, scale, height);
    clusterBadgeBoxes.forEach(({ cl, x, badge, bw, bx }, ci) => {
      const cy = packedClusters.rows[ci] * clusterRowH + 2;
      s("line", { class: "sim-tie", x1: x, x2: x, y1: cy + 15, y2: height }, svg);
      const targetStep = cl.steps.find((st) => st.status === "failed") ?? cl.steps[0];
      const cg = s(
        "g",
        {
          class: "sim-cluster",
          "data-cluster-at": cl.at,
          "data-step": targetStep.index,
          tabindex: "0",
          role: "button",
          "aria-label": c.t("step.simultaneousLabel", { at: fmtMs(cl.at), count: cl.steps.length })
        },
        svg
      );
      s("rect", { x: bx, y: cy, width: bw, height: 15, rx: 7 }, cg);
      s("text", { x: bx + bw / 2, y: cy + 11, "text-anchor": "middle", text: badge }, cg);
      tooltip(
        cg,
        [
          c.t("step.simultaneousHeading", { at: fmtMs(cl.at), count: cl.steps.length }),
          ...cl.steps.map((st) => stepTitle(st, m.tl.scenario?.file ?? null, c.t))
        ].join("\n")
      );
      cg.addEventListener("keydown", (e) => {
        const ke = e;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          ke.stopPropagation();
          callbacks.onFocusCluster(cl.at, targetStep.index);
        }
      });
    });
    items.forEach((it, i) => {
      const y = clusterH + rows[i] * STEP_ROW + 4;
      const bh = STEP_ROW - 6;
      const chosen = it.st.index === c.state.step ? " selected" : "";
      const g = s(
        "g",
        {
          class: `step st-${statusClass(it.st.status)}${chosen}`,
          "data-step": it.st.index,
          tabindex: "0",
          role: "button",
          "aria-label": c.t("step.ariaLabel", {
            index: it.st.index,
            label: nonEmptyString(it.st.name) ?? String(it.st.kind),
            status: c.statusWord(it.st.status),
            at: fmtMs(it.start)
          })
        },
        svg
      );
      g.addEventListener("keydown", (e) => {
        const ke = e;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          ke.stopPropagation();
          callbacks.onFocusStep(it.st.index, { preserveZoom: true });
        }
      });
      const x0 = scale.x(it.start);
      const x1 = scale.x(it.end);
      if (it.st.status === "skipped") {
        s("rect", { class: "skipped", x: x0 - 5, y, width: 10, height: bh }, g);
      } else if (it.point) {
        s(
          "path",
          { class: "marker", d: `M${x0} ${y} l6 ${bh / 2} l-6 ${bh / 2} l-6 ${-bh / 2} z` },
          g
        );
      } else {
        s("rect", { class: "bar", x: x0, y, width: x1 - x0, height: bh, rx: 3 }, g);
        if (it.open)
          s(
            "path",
            { class: "open", d: `M${x1 - 7} ${y - 1} l7 ${bh / 2 + 1} l-7 ${bh / 2 + 1}` },
            g
          );
      }
      if (isNum(it.st.at_ms) && it.st.at_ms !== it.start && it.st.status !== "unfinished") {
        const xa = scale.x(it.st.at_ms);
        s("line", { class: "decided", x1: xa, x2: xa, y1: y - 2, y2: y + bh + 2 }, g);
      }
      if (it.limit !== null) {
        const xl = scale.x(it.limit);
        s("line", { class: "limit", x1, x2: xl, y1: y + bh / 2, y2: y + bh / 2 }, g);
        s("line", { class: "limit", x1: xl, x2: xl, y1: y + 2, y2: y + bh - 2 }, g);
      }
      if (it.inside && it.narrow) {
        const visX0 = Math.max(0, x0);
        const visX1 = Math.min(scale.width, x1);
        s(
          "text",
          {
            class: "step-label",
            x: (visX0 + visX1) / 2,
            y: y + bh - 4,
            "text-anchor": "middle",
            text: it.displayLabel
          },
          g
        );
      } else if (it.left) {
        s(
          "text",
          {
            class: "step-label",
            x: x0 - (it.point ? 8 : 5),
            y: y + bh - 4,
            "text-anchor": "end",
            text: it.displayLabel
          },
          g
        );
      } else {
        const lx = it.point ? Math.max(x0, 0) + 8 : it.inside ? Math.max(x0, 0) + 5 : Math.min(scale.width, scale.x(it.limit ?? it.end)) + 5;
        s(
          "text",
          {
            class: "step-label",
            x: lx,
            y: y + bh - 4,
            text: it.displayLabel
          },
          g
        );
      }
      const stName = nonEmptyString(it.st.name);
      const stFrames = callStackFrames(it.st.call_stack, m.tl.scenario?.file ?? null, c.t);
      const lines = [
        stepTitle(it.st, m.tl.scenario?.file ?? null, c.t),
        stName,
        String(it.st.text ?? ""),
        ...stFrames.map((fr) => `${c.t("failure.calledFrom")} ${fr}`),
        c.t("step.times", {
          start: fmtMs(it.st.start_ms),
          decided: fmtMs(it.st.at_ms),
          end: fmtMs(it.st.end_ms)
        })
      ].filter((x) => x !== null && x !== "");
      if (it.st.message) lines.push(it.st.message);
      if (typeof it.st.expect_skipped === "string")
        lines.push(c.t("step.expectSkipped", { why: it.st.expect_skipped }));
      tooltip(g, lines.join("\n"));
    });
    commonFront(svg, m, scale, height);
    return lane;
  }
  function eventsLane(c, m, scale, onPin) {
    const height = 24;
    const head = h(
      "div",
      {},
      h("strong", { text: c.t("events.stripLabel") }),
      h("div", { class: "readout small", id: "cursor-events" })
    );
    const { lane, svg } = laneShell(head, height, scale, "ecu-events");
    commonBack(svg, m, scale, height);
    const visible = m.eventGroups.filter((grp) => grp.atMs >= scale.t0 && grp.atMs <= scale.t1);
    let lastBadgeRight = -Infinity;
    for (const grp of visible) {
      const x = scale.x(grp.atMs);
      const count = grp.events.length;
      const label = count > 1 ? c.t("events.clusterLabel", { at: fmtMs(grp.atMs), count }) : `${fmtMs(grp.atMs)} · ${grp.events[0].participant} [${grp.events[0].level}]: ${grp.events[0].text}`;
      const g = s(
        "g",
        {
          class: `ev-tick ev-${grp.severity}`,
          "data-event-at": grp.atMs,
          "data-testid": "ecu-event-tick",
          tabindex: "0",
          role: "button",
          "aria-label": label
        },
        svg
      );
      s("line", { x1: x, x2: x, y1: 3, y2: height - 3 }, g);
      if (count > 1) {
        const badge = `×${count}`;
        const bw = Math.max(20, estimateTextWidth(badge) + 7);
        const bx = Math.min(Math.max(2, x - bw / 2), Math.max(2, scale.width - bw - 2));
        if (bx >= lastBadgeRight + 2) {
          lastBadgeRight = bx + bw;
          s("rect", { class: "ev-badge-bg", x: bx, y: 4, width: bw, height: 15, rx: 7 }, g);
          s(
            "text",
            {
              class: "ev-badge-txt",
              x: bx + bw / 2,
              y: 14.5,
              "text-anchor": "middle",
              text: badge
            },
            g
          );
        } else {
          s("circle", { class: "ev-dot", cx: x, cy: height / 2, r: 4 }, g);
        }
      } else {
        s("circle", { class: "ev-dot", cx: x, cy: height / 2, r: 3.5 }, g);
      }
      const tipLines = grp.events.map(
        (ev) => `${fmtMs(ev.atMs)} · ${ev.participant} [${ev.level}]: ${ev.text}`
      );
      tooltip(g, tipLines.join("\n"));
      g.addEventListener("keydown", (e) => {
        const ke = e;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          ke.stopPropagation();
          onPin(grp.atMs, { eventIndex: grp.events[0].index });
        }
      });
    }
    commonFront(svg, m, scale, height);
    return lane;
  }
  function variableLane(c, m, v, scale, onRedraw) {
    const kind = laneKind(v);
    const both = Boolean(v.written && v.sampled);
    const strip = v.lines.length ? STRIP_HEIGHT : 0;
    const bandCount = both ? 2 : 1;
    const numberHeight = c.options.compact ? COMPACT_NUMBER_HEIGHT : LANE_NUMBER_HEIGHT;
    const plotH = kind === "number" ? numberHeight : BAND_HEIGHT * bandCount + 8;
    const height = strip + plotH;
    const info = v.info;
    const range = isNum(info.min) && isNum(info.max) ? c.t("lane.range", { min: fmtNum(info.min), max: fmtNum(info.max) }) : null;
    const meta = [
      info.causality ?? null,
      info.type,
      info.unit || null,
      range,
      isNum(info.ecu_step_ms) ? c.t("lane.ecuStep", { ms: fmtMs(info.ecu_step_ms) }) : null
    ].filter(Boolean).join(" · ");
    const fit = defaultFit(v) !== c.state.fit.has(v.name);
    const labels = c.options.labels;
    const label = labels && Object.prototype.hasOwnProperty.call(labels, v.name) && typeof labels[v.name] === "string" ? labels[v.name] : null;
    const readout = h("div", { class: "readout small" });
    const writtenEnd = m.recordedTo ?? (v.written && v.written.t.length ? v.written.t[v.written.t.length - 1] : null);
    const writtenStates = /* @__PURE__ */ new Set();
    if (v.written && v.written.notAppliedFrom !== null) {
      for (let i = v.written.notAppliedFrom; i < v.written.t.length; i++)
        writtenStates.add(pointState(v.written, i));
      if (keptValue(v.written, writtenEnd)) writtenStates.add("held");
    }
    const [fitLo, fitHi] = kind === "number" ? laneRange(v, true) : [0, 1];
    const head = h(
      "div",
      {},
      h(
        "div",
        { class: "lane-head-top" },
        h(
          "div",
          { class: "lane-title" },
          label ? h("span", { class: "var-label", text: label }) : null,
          h("code", {
            class: `var-name${v.failing ? " failing" : ""}`,
            title: v.name,
            text: v.name
          })
        ),
        h("button", {
          type: "button",
          class: "lane-hide",
          "aria-label": c.t("lane.hide", { name: v.name }),
          title: c.t("lane.hide", { name: v.name }),
          onclick: () => {
            const ev = new CustomEvent("variablehide", {
              detail: { variable: v.name },
              bubbles: true,
              cancelable: true
            });
            c.host.dispatchEvent(ev);
            if (!ev.defaultPrevented && c.options.variables === null) {
              c.state.hiddenVars.add(v.name);
              onRedraw();
            }
          },
          text: "×"
        })
      ),
      h("div", { class: "lane-meta muted small", title: meta, text: meta }),
      h(
        "div",
        { class: "legend small" },
        v.written ? h(
          "span",
          { class: "key sent" },
          c.t(both && kind !== "number" ? "legend.sentUpper" : "legend.sent")
        ) : null,
        v.sampled ? h(
          "span",
          { class: "key seen" },
          c.t(both && kind !== "number" ? "legend.seenLower" : "legend.seen")
        ) : null,
        writtenStates.has("not-applied") ? h("span", { class: "key not-applied" }, c.t("legend.notApplied")) : null,
        writtenStates.has("not-known") ? h("span", { class: "key not-known" }, c.t("legend.notKnown")) : null,
        writtenStates.has("held") ? h("span", { class: "key held" }, c.t("legend.held")) : null,
        v.written && v.written.base ? h("span", { class: "key base" }, c.t("legend.base")) : null,
        kind === "number" && isNum(info.min) && isNum(info.max) ? h("button", {
          type: "button",
          class: "link",
          "aria-pressed": fit ? "true" : "false",
          title: fit ? c.t("fit.toDeclared", { min: fmtNum(info.min), max: fmtNum(info.max) }) : c.t("fit.toValues", { min: fmtNum(fitLo), max: fmtNum(fitHi) }),
          onclick: () => {
            if (c.state.fit.has(v.name)) c.state.fit.delete(v.name);
            else c.state.fit.add(v.name);
            onRedraw();
          },
          text: fit ? c.t("fit.values") : c.t("fit.declared")
        }) : null
      ),
      readout,
      ...v.notes.map((n) => h("div", { class: "note small", text: c.t("lane.note", { text: n }) }))
    );
    const { lane, svg } = laneShell(head, height, scale, v.failing ? "failing" : "");
    const hoverValue = h("span");
    const hover = h(
      "div",
      { class: "hover-readout small", "aria-hidden": "true" },
      h("strong", { text: label ?? v.name }),
      hoverValue
    );
    svg.parentElement?.append(hover);
    c.state.readouts.push({ el: readout, hoverValue, v });
    svg.setAttribute("aria-label", c.t("lane.label", { name: label ?? v.name }));
    commonBack(svg, m, scale, height);
    if (strip) drawLines(c, svg, m, v, scale);
    const area = { y0: strip + 4, y1: height - 4 };
    for (const [source, gap] of Object.entries(v.gaps)) {
      if (!gap) continue;
      if (gap.before < scale.t0 || gap.from > scale.t1) continue;
      const x0 = Math.max(0, scale.x(gap.from));
      const x1 = Math.min(scale.width, scale.x(gap.before));
      tooltip(
        s(
          "rect",
          {
            class: "dropped",
            x: x0,
            y: area.y0,
            width: Math.max(1, x1 - x0),
            height: area.y1 - area.y0
          },
          svg
        ),
        c.t("lane.dropped", {
          count: gap.dropped,
          source,
          from: fmtMs(gap.from),
          to: fmtMs(gap.before)
        })
      );
    }
    const sampledEnd = v.sampled ? v.sampled.lastMs ?? m.recordedTo : null;
    if (kind === "number") {
      const [lo, hi] = laneRange(v, fit);
      const y = (val) => area.y1 - (val - lo) / (hi - lo || 1) * (area.y1 - area.y0);
      s("text", { class: "range-label", x: 2, y: area.y0 + 9, text: fmtNum(hi) }, svg);
      s("text", { class: "range-label", x: 2, y: area.y1 - 2, text: fmtNum(lo) }, svg);
      drawBandsNumber(c, svg, v, scale, y, area, lo, hi);
      if (v.sampled)
        drawNumberSeries(
          c,
          svg,
          holdSegments(v.sampled, sampledEnd, v.gaps.sampled),
          scale,
          y,
          "seen"
        );
      if (v.written) {
        const segs = holdSegments(v.written, writtenEnd, v.gaps.written);
        if (v.written.base) drawBase(svg, segs, scale, y);
        drawNumberSeries(c, svg, segs, scale, y, "sent");
      }
      drawMarks(
        c,
        svg,
        v,
        scale,
        (val) => isNum(val) ? y(Math.min(hi, Math.max(lo, val))) : (area.y0 + area.y1) / 2,
        area
      );
    } else {
      const bands = [];
      if (v.written) bands.push(["sent", v.written, writtenEnd, v.gaps.written]);
      if (v.sampled) bands.push(["seen", v.sampled, sampledEnd, v.gaps.sampled]);
      const marked = new Set(v.marks.filter((mk) => mk.kind === "write").map((mk) => mk.at));
      const condMarked = new Set(
        v.marks.filter((mk) => mk.kind === "condition" || mk.kind === "compared").map((mk) => mk.at)
      );
      bands.forEach(([cls, series, end, gap], i) => {
        const y0 = area.y0 + i * BAND_HEIGHT;
        drawStateBand(
          c,
          svg,
          mergeEqual(holdSegments(series, end, gap)),
          scale,
          y0,
          BAND_HEIGHT - 4,
          cls,
          kind,
          info,
          cls === "sent" ? marked : /* @__PURE__ */ new Set(),
          condMarked
        );
      });
      drawBandsState(c, svg, v, scale, area, info);
      drawMarks(c, svg, v, scale, () => area.y0 + (BAND_HEIGHT - 4) / 2, area, m);
    }
    if (!v.written && !v.sampled && !v.notes.length) {
      s("text", { class: "empty-label", x: 6, y: height / 2 + 4, text: c.t("lane.noValues") }, svg);
    }
    commonFront(svg, m, scale, height);
    return lane;
  }
  function drawLines(c, svg, m, v, scale) {
    for (const l of v.lines) {
      if (!isNum(l.from_ms)) continue;
      const known = knows(KNOWN.lineKind, l.kind);
      const x0 = scale.x(l.from_ms);
      const text2 = lineTitle(l, m.tl.scenario?.file ?? null, c.t);
      const g = tooltip(s("g", { class: `line-mark line-${known ? l.kind : "unknown"}` }, svg), text2);
      if (!known) {
        s("line", { x1: x0, x2: x0, y1: 1, y2: STRIP_HEIGHT - 2 }, g);
        if (isNum(l.to_ms))
          s("line", { x1: scale.x(l.to_ms), x2: scale.x(l.to_ms), y1: 1, y2: STRIP_HEIGHT - 2 }, g);
        continue;
      }
      if (l.kind === "set") {
        s("path", { d: `M${x0} 2 l4 4 l-4 4 l-4 -4 z` }, g);
        continue;
      }
      let end = l.kind === "dither" ? l.until ?? m.domain[1] : isNum(l.to_ms) ? l.to_ms : l.from_ms;
      if (isNum(l.stopped_at_ms)) end = Math.min(end, l.stopped_at_ms);
      if (l.kind === "dither" && !l.shape) {
        s("path", { d: `M${x0 - 3} 3 l6 6 m0 -6 l-6 6` }, g);
        continue;
      }
      const x1 = scale.x(end);
      s("rect", { x: x0, y: 2, width: Math.max(2, x1 - x0), height: STRIP_HEIGHT - 5, rx: 2 }, g);
      const label = l.shape && typeof l.shape.type === "string" ? `${l.kind === "dither" ? "dither " : ""}${l.shape.type}` : l.kind;
      if (x1 - x0 > label.length * 6 + 6)
        s("text", { x: Math.max(x0, 0) + 3, y: STRIP_HEIGHT - 4, text: label }, g);
    }
  }
  var STATE_TITLES = {
    "not-applied": "state.notApplied",
    "not-known": "state.notKnown",
    held: "state.held"
  };
  function drawNumberSeries(c, svg, segs, scale, y, cls) {
    const stateTitle = (st) => c.t(STATE_TITLES[st]);
    const shown = decimate(segs, scale);
    const groups = {
      main: [],
      "not-applied": [],
      "not-known": [],
      held: []
    };
    let prev = null;
    for (const seg of shown) {
      const key = Object.prototype.hasOwnProperty.call(groups, seg.state) ? seg.state : "main";
      if (!isNum(seg.v)) {
        prev = null;
        continue;
      }
      const x0 = scale.x(seg.from);
      const x1 = scale.x(seg.to);
      let d = "";
      if (prev && prev.key === key && Math.abs(prev.x - x0) < 0.5)
        d += `M${x0} ${prev.y}L${x0} ${y(seg.v)}`;
      if (seg.min !== seg.max && isNum(seg.min) && isNum(seg.max))
        d += `M${x0} ${y(seg.min)}L${x0} ${y(seg.max)}`;
      d += `M${x0} ${y(seg.v)}L${Math.max(x1, x0 + 0.5)} ${y(seg.v)}`;
      groups[key].push(d);
      prev = seg.state === "alone" ? null : { key, x: x1, y: y(seg.v) };
      if (seg.state === "alone" || unapplied(seg.state)) {
        const pt = s(
          "circle",
          { class: `pt ${cls} ${seg.state}`, cx: x0, cy: y(seg.v), r: 2.5 },
          svg
        );
        if (unapplied(seg.state))
          tooltip(
            pt,
            c.t("state.at", {
              title: stateTitle(seg.state),
              value: fmtValue(seg.v),
              at: fmtMs(seg.from)
            })
          );
      }
    }
    if (groups["main"].length) s("path", { class: `series ${cls}`, d: groups["main"].join("") }, svg);
    for (const key of ["held", "not-applied", "not-known"]) {
      if (groups[key].length)
        tooltip(
          s("path", { class: `series ${cls} ${key}`, d: groups[key].join("") }, svg),
          stateTitle(key)
        );
    }
  }
  function drawBase(svg, segs, scale, y) {
    const d = decimate(segs, scale).filter((seg) => isNum(seg.base) && seg.state !== "held").map(
      (seg) => `M${scale.x(seg.from)} ${y(seg.base)}L${Math.max(scale.x(seg.to), scale.x(seg.from) + 0.5)} ${y(seg.base)}`
    ).join("");
    if (d) s("path", { class: "series base", d }, svg);
  }
  function drawStateBand(c, svg, segs, scale, y0, height, cls, kind, info, marked, condMarked) {
    const stateTitle = (st) => c.t(STATE_TITLES[st]);
    let before = null;
    for (const { seg, y, height: rh } of stateBandLayout(decimate(segs, scale), y0, height)) {
      if (seg.v === void 0) continue;
      let x0 = Math.max(-1, scale.x(seg.from));
      if (before && before.y === y && before.from === seg.from)
        x0 = Math.max(x0, before.x1, marked.has(seg.from) ? scale.x(seg.from) + 6 : -Infinity);
      const x1 = Math.min(scale.width + 1, scale.x(seg.to));
      const w = Math.max(seg.to === seg.from || unapplied(seg.state) ? 3 : 0.5, x1 - x0);
      before = { from: seg.from, y, x1: x0 + w };
      let fillCls;
      if (seg.v === null) fillCls = "null";
      else if (seg.min !== seg.max) fillCls = "mixed";
      else if (kind === "bool") fillCls = seg.v ? "true" : "false";
      else fillCls = `e${Math.abs(Number(seg.v)) % 3}`;
      const r = s(
        "rect",
        { class: `state ${cls} ${seg.state} v-${fillCls}`, x: x0, y, width: w, height: rh },
        svg
      );
      const value = fmtValue(seg.v, info);
      tooltip(
        r,
        seg.state === "held" ? c.t("state.fromTo", {
          title: stateTitle("held"),
          value,
          from: fmtMs(seg.from),
          to: fmtMs(seg.to)
        }) : unapplied(seg.state) ? c.t("state.at", { title: stateTitle(seg.state), value, at: fmtMs(seg.from) }) : c.t("state.from", { value, from: fmtMs(seg.from) })
      );
      if (seg.state === "held" || unapplied(seg.state) && marked.has(seg.from)) continue;
      const textVal = fillCls === "mixed" ? "…" : value;
      const name = kind === "enum" && info && Array.isArray(info.items) ? info.items.find((i) => i && i.value === seg.v)?.name ?? textVal : textVal;
      const suffixMap = {
        "not-applied": c.t("state.notAppliedSuffix"),
        "not-known": c.t("state.notKnownSuffix")
      };
      const said = suffixMap[seg.state];
      const label = said && w > (name + said).length * 6.5 + 6 ? name + said : name;
      if (w > label.length * 6.5 + 6) {
        s(
          "text",
          {
            class: `state-label ${seg.state}`,
            x: Math.max(x0, 0) + 3,
            y: y + rh - 6,
            text: label
          },
          svg
        );
      } else if (seg.from === seg.to && !unapplied(seg.state) && seg.state !== "alone" && x0 >= 0 && x0 <= scale.width) {
        s("line", { class: "state-edge-tick", x1: x0, x2: x0, y1: y, y2: y + rh }, svg);
        if (!condMarked || !condMarked.has(seg.from)) {
          const edgeText = `→ ${name}`;
          const edgeW = estimateTextWidth(edgeText) + 6;
          const placeLeft = x0 + edgeW + 4 > scale.width;
          s(
            "text",
            {
              class: "state-edge-label",
              x: placeLeft ? x0 - 4 : x0 + 4,
              y: y + rh - 5,
              "text-anchor": placeLeft ? "end" : "start",
              text: edgeText
            },
            svg
          );
        }
      }
    }
  }
  function bandClass(b) {
    return b.failed ? "bad" : b.status === "passed" ? "ok" : "neutral";
  }
  function bandTitle(c, b, info) {
    const range = b.mode === "at" ? c.t("band.at", { at: fmtMs(b.from) }) : c.t("band.range", { from: fmtMs(b.from), to: fmtMs(b.until) });
    const limit = b.limit !== null && b.limit !== b.to ? c.t("band.limit", { limit: fmtMs(b.limit) }) : "";
    const result = b.failed ? c.t("band.didNotHold") : b.status === "passed" ? c.t("band.held") : c.t("band.stepStatus", { status: c.statusWord(b.status) });
    return c.t("band.title", {
      step: b.step,
      mode: b.mode,
      compare: compareText(b.compare, info, c.t),
      range,
      limit,
      result
    });
  }
  function drawBandsNumber(c, svg, v, scale, y, area, lo, hi) {
    const clampY = (val) => y(Math.min(hi, Math.max(lo, val)));
    for (const b of v.bands) {
      const bandEnd = b.limit !== null ? Math.max(b.to, b.limit) : b.to;
      if (bandEnd < scale.t0 || b.from > scale.t1) continue;
      const x0 = scale.x(b.from);
      const x1 = Math.max(scale.x(b.to), x0 + 3);
      const g = tooltip(s("g", { class: `band ${bandClass(b)}` }, svg), bandTitle(c, b, v.info));
      const slices = Array.isArray(b.slices) ? b.slices : [];
      for (const sl of slices) {
        if (sl.discrete || sl.to < scale.t0 || sl.from > scale.t1) continue;
        const sx0 = scale.x(sl.from);
        const minW = sl.to === sl.from || slices.length === 1 ? 3 : 0.5;
        const sx1 = Math.max(scale.x(sl.to), sx0 + minW);
        const target = b.dynamic ? tooltip(
          s("g", { class: "band-slice" }, g),
          c.t("band.sliceRange", {
            compare: compareText(sl.resolved, v.info, c.t),
            from: fmtMs(sl.from),
            to: fmtMs(sl.to)
          })
        ) : g;
        if (sl.hasBound) {
          let top;
          let bottom;
          if (sl.lo === sl.hi) {
            const cy = clampY(sl.lo);
            [top, bottom] = [cy - 2, cy + 2];
          } else {
            top = sl.hi === Infinity ? area.y0 : clampY(sl.hi);
            bottom = sl.lo === -Infinity ? area.y1 : clampY(sl.lo);
          }
          s(
            "rect",
            {
              class: "allowed",
              x: sx0,
              y: top,
              width: sx1 - sx0,
              height: Math.max(2, bottom - top)
            },
            target
          );
        }
        const drawn = /* @__PURE__ */ new Set();
        const drawLine = (val, ne) => {
          const key = `${ne ? "ne" : "th"}:${val}`;
          if (drawn.has(key)) return;
          drawn.add(key);
          const ty = clampY(val);
          s(
            "line",
            { class: `threshold${ne ? " ne" : ""}`, x1: sx0, x2: sx1, y1: ty, y2: ty },
            target
          );
        };
        for (const r of sl.resolved) {
          if (!isNum(r.value)) continue;
          if (r.op === "ne") drawLine(r.value, true);
          else if (r.op === "eq") drawLine(r.value, false);
          else if (r.op === "near") {
            if (r.value >= sl.lo && r.value <= sl.hi) drawLine(r.value, false);
          } else if (r.op === "ge" || r.op === "gt") {
            if (r.value === sl.lo) drawLine(sl.lo, false);
          } else if (r.op === "le" || r.op === "lt") {
            if (r.value === sl.hi) drawLine(sl.hi, false);
          }
        }
      }
      if (b.limit !== null && b.limit > b.to) {
        const xl = scale.x(b.limit);
        const limitVal = isNum(b.limitValue) ? b.limitValue : isNum(b.compare[0] && b.compare[0].value) ? b.compare[0].value : null;
        const ty = limitVal !== null ? clampY(limitVal) : (area.y0 + area.y1) / 2;
        s("line", { class: "threshold limit", x1, x2: xl, y1: ty, y2: ty }, g);
      }
    }
  }
  function drawBandsState(c, svg, v, scale, area, info) {
    for (const b of v.bands) {
      if (b.to < scale.t0 || b.from > scale.t1) continue;
      const g = tooltip(s("g", { class: `band ${bandClass(b)}` }, svg), bandTitle(c, b, info));
      const slices = Array.isArray(b.slices) ? b.slices : [];
      if (!b.dynamic) {
        if (!slices.length) continue;
        const x0 = scale.x(b.from);
        const x1 = Math.max(scale.x(b.to), x0 + 3);
        s(
          "rect",
          {
            class: "expect-box",
            x: x0,
            y: area.y0 - 2,
            width: x1 - x0,
            height: area.y1 - area.y0 + 4
          },
          g
        );
        const textVal = c.t("band.expect", { compare: compareText(b.compare, info, c.t) });
        if (x1 - x0 > textVal.length * 6 + 4)
          s("text", { class: "expect-label", x: x0 + 3, y: area.y1 - 1, text: textVal }, g);
        continue;
      }
      for (const sl of slices) {
        if (sl.to < scale.t0 || sl.from > scale.t1) continue;
        const sx0 = scale.x(sl.from);
        const minW = sl.to === sl.from || slices.length === 1 ? 3 : 1;
        const sx1 = Math.max(scale.x(sl.to), sx0 + minW);
        const resolvedText = compareText(sl.resolved, info, c.t);
        const sg = tooltip(
          s("g", { class: "band-slice" }, g),
          c.t("band.sliceRange", {
            compare: resolvedText,
            from: fmtMs(sl.from),
            to: fmtMs(sl.to)
          })
        );
        s(
          "rect",
          {
            class: "expect-box dynamic",
            x: sx0,
            y: area.y0 - 2,
            width: sx1 - sx0,
            height: area.y1 - area.y0 + 4
          },
          sg
        );
        const label = c.t("band.expect", { compare: resolvedText });
        if (sx1 - sx0 > label.length * 6 + 4)
          s("text", { class: "expect-label", x: sx0 + 3, y: area.y1 - 1, text: label }, sg);
        else if (sx1 - sx0 > resolvedText.length * 6 + 4)
          s("text", { class: "expect-label", x: sx0 + 3, y: area.y1 - 1, text: resolvedText }, sg);
      }
    }
  }
  function drawMarks(c, svg, v, scale, yOf, area, m) {
    const discrete = laneKind(v) !== "number";
    for (const mk of v.marks) {
      if (!isNum(mk.at) || mk.at < scale.t0 || mk.at > scale.t1) continue;
      const x = scale.x(mk.at);
      const cy = yOf(mk.value);
      if (mk.kind === "condition") {
        const g = tooltip(
          s("g", { class: "mark bad" }, svg),
          mk.text === null ? c.t("mark.noValueAt", { at: fmtMs(mk.at) }) : c.t("mark.was", { value: mk.text, at: fmtMs(mk.at) })
        );
        s("circle", { cx: x, cy, r: 5 }, g);
        const endEdgeFlip = discrete && m && m.recordedTo === mk.at && v.sampled && v.sampled.t.length > 0 && v.sampled.t[v.sampled.t.length - 1] === mk.at;
        const baseLabel = mk.text === null ? c.t("mark.noValue") : mk.text;
        const label = endEdgeFlip && mk.text !== null ? `→ ${baseLabel}` : baseLabel;
        const left = x + estimateTextWidth(label) + 12 > scale.width;
        s(
          "text",
          {
            class: endEdgeFlip ? "state-edge-label" : null,
            x: left ? x - 8 : x + 8,
            y: Math.max(area.y0 + 10, cy - 4),
            "text-anchor": left ? "end" : "start",
            text: label
          },
          g
        );
      } else if (mk.kind === "compared") {
        const g = tooltip(
          s("g", { class: "mark bad compared" }, svg),
          mk.text === null ? c.t("mark.comparedNoValueAt", { at: fmtMs(mk.at), variable: mk.against ?? "?" }) : c.t("mark.comparedWas", {
            value: mk.text,
            at: fmtMs(mk.at),
            variable: mk.against ?? "?"
          })
        );
        s("path", { d: `M${x} ${cy - 6} l6 6 l-6 6 l-6 -6 z` }, g);
        const label = mk.text === null ? c.t("mark.noValue") : mk.text;
        const left = x + label.length * 6.5 + 10 > scale.width;
        s(
          "text",
          {
            x: left ? x - 9 : x + 9,
            y: Math.max(area.y0 + 10, cy - 4),
            "text-anchor": left ? "end" : "start",
            text: label
          },
          g
        );
      } else {
        const cls = mk.applied === true ? "ok" : mk.applied === false ? "bad" : "warn";
        const word = mk.applied === true ? c.t("mark.applied") : mk.applied === false ? mk.sent === false ? c.t("mark.notSent") : c.t("mark.notApplied") : c.t("mark.notKnownWhether");
        const g = tooltip(
          s("g", { class: `mark write ${cls}${mk.cause ? " cause" : ""}` }, svg),
          c.t("mark.write", {
            value: fmtValue(mk.value, v.info, true),
            at: fmtMs(mk.at),
            word,
            cause: mk.cause ? c.t("mark.cause") : ""
          })
        );
        s("rect", { x: x - 5, y: cy - 5, width: 10, height: 10, rx: 2 }, g);
        s(
          "text",
          {
            class: "glyph",
            x,
            y: cy + 4,
            "text-anchor": "middle",
            text: mk.applied === true ? "✓" : mk.applied === false ? "✗" : "?"
          },
          g
        );
        const label = c.t("mark.label", {
          value: fmtValue(mk.value, v.info),
          word: mk.applied === null ? c.t("mark.notKnown") : word
        });
        const left = x + label.length * 6.5 + 10 > scale.width;
        s(
          "text",
          {
            x: left ? x - 9 : x + 9,
            y: Math.max(area.y0 + 10, cy - 6),
            "text-anchor": left ? "end" : "start",
            text: label
          },
          g
        );
      }
    }
  }

  // src/controls.ts
  function stepOf(c, index) {
    return c.state.model ? c.state.model.steps.find((st) => st.index === index) : void 0;
  }
  function syncStepSelection(c) {
    for (const row of c.root.querySelectorAll("tr[data-step]")) {
      const htmlRow = row;
      htmlRow.classList.toggle("selected", Number(htmlRow.dataset["step"]) === c.state.step);
    }
  }
  function renderStepBlock(c, m, step, clickable) {
    const title = stepTitle(step, m.tl.scenario?.file ?? null, c.t);
    const stepName = nonEmptyString(step.name);
    const frames = callStackFrames(step.call_stack, m.tl.scenario?.file ?? null, c.t);
    const timings = c.t("step.times", {
      start: fmtMs(step.start_ms),
      decided: fmtMs(step.at_ms),
      end: fmtMs(step.end_ms)
    });
    const watch = step.watch;
    const conditions = Array.isArray(watch?.conditions) ? watch.conditions.filter((cond) => isObject(cond) && typeof cond.variable === "string") : [];
    const modes = {
      once: "step.matchOnce",
      at: "step.matchAt",
      always: "step.matchThroughout",
      during: "step.matchThroughout"
    };
    const mode = watch && Object.hasOwn(modes, watch.mode) ? modes[watch.mode] : null;
    const titleEl = clickable ? h("button", {
      type: "button",
      class: "link",
      onclick: () => focusStepImpl(c, step.index, { preserveZoom: true }),
      text: title
    }) : h("strong", { text: title });
    return [
      h(
        "div",
        { class: clickable ? "sim-item-head" : "detail-heading" },
        titleEl,
        stepName ? h("span", { text: stepName }) : null,
        h("span", { class: "muted", text: timings })
      ),
      frames.length ? h(
        "div",
        { class: "muted small", "data-testid": "step-call-stack" },
        `${c.t("failure.calledFrom")} ${frames.join(" → ")}`
      ) : null,
      conditions.length && watch ? h(
        "div",
        {},
        mode ? h("div", {
          text: c.t(mode, { from: fmtMs(watch.from_ms), to: fmtMs(watch.to_ms) })
        }) : null,
        h(
          "ul",
          {},
          conditions.map(
            (cond) => h(
              "li",
              {},
              h("code", { text: cond.variable }),
              ` ${compareText(cond.compare, m.byName.get(cond.variable)?.info, c.t)}`
            )
          )
        )
      ) : h("div", { text: step.text ?? "" }),
      step.message ? h("div", { class: "message st-failed", text: step.message }) : null
    ].filter((el) => el !== null);
  }
  function updateStepDetails(c, preferred) {
    const m = c.state.model;
    const panel = c.$("step-details");
    if (!panel) return;
    const step = preferred ?? stepOf(c, c.state.step) ?? m?.failure?.step ?? m?.steps.find((st) => Array.isArray(st.watch?.conditions) && st.watch.conditions.length) ?? m?.steps[0];
    panel.hidden = !step;
    if (!step || !m) return;
    const simGroups = m.simGroups ?? sameStartGroups(m.steps);
    const siblings = isNum(step.start_ms) ? simGroups.get(step.start_ms) : null;
    const sig = siblings ? `sim:${step.start_ms}:${step.index}:${siblings.map((x) => x.index).join(",")}` : String(step.index);
    if (panel.dataset["step"] === sig) return;
    panel.dataset["step"] = sig;
    if (siblings && siblings.length >= 2) {
      panel.replaceChildren(
        h("div", {
          class: "sim-banner",
          "data-testid": "simultaneous-banner",
          text: c.t("step.simultaneousHeading", {
            at: fmtMs(step.start_ms),
            count: siblings.length
          })
        }),
        h(
          "div",
          { class: "sim-list", "data-testid": "simultaneous-list" },
          ...siblings.map(
            (sib) => h(
              "div",
              {
                class: `sim-item${sib.index === step.index ? " selected" : ""}`,
                "data-sim-step": sib.index
              },
              ...renderStepBlock(c, m, sib, true)
            )
          )
        )
      );
      panel.scrollTop = 0;
      return;
    }
    panel.replaceChildren(...renderStepBlock(c, m, step, false));
    panel.scrollTop = 0;
  }
  function updateCursor(c, hoveredStep) {
    const st = c.state;
    const m = st.model;
    const at = st.cursor;
    const chart = c.$("chart");
    if (!chart) return;
    const cursorLine = c.$("cursor-line");
    if (cursorLine) {
      cursorLine.className = ["cursor-line", st.pinned ? "pinned" : ""].filter(Boolean).join(" ");
    }
    const unpinBtn = c.$("unpin-cursor");
    if (unpinBtn) unpinBtn.hidden = !st.pinned;
    const clearRefBtn = c.$("clear-ref");
    if (clearRefBtn) clearRefBtn.hidden = st.refCursor === null;
    if (m && st.view && st.refCursor !== null && st.refCursor >= st.view[0] && st.refCursor <= st.view[1]) {
      const refScale = makeScale(st.view[0], st.view[1], st.width);
      chart.setAttribute("data-ref", "");
      chart.style.setProperty("--ref-x", `${refScale.x(st.refCursor)}px`);
    } else {
      chart.removeAttribute("data-ref");
    }
    if (!m || !st.view || at === null || at < st.view[0] || at > st.view[1]) {
      chart.removeAttribute("data-hover");
      chart.removeAttribute("data-cursor-side");
      for (const { el } of st.readouts) el.title = el.textContent = "";
      const time2 = c.$("cursor-time");
      if (time2) time2.title = time2.textContent = c.t("chart.virtualTime");
      const steps2 = c.$("cursor-steps");
      if (steps2) steps2.title = steps2.textContent = "";
      const evReadout2 = c.$("cursor-events");
      if (evReadout2) evReadout2.title = evReadout2.textContent = "";
      updateStepDetails(c);
      syncEcuEventsCursor(c);
      syncCanFramesCursor(c);
      return;
    }
    const scale = makeScale(st.view[0], st.view[1], st.width);
    const x = scale.x(at);
    const right = x < scale.width / 2;
    chart.setAttribute("data-cursor-side", right ? "right" : "left");
    chart.style.setProperty("--cursor-x", `${x}px`);
    chart.style.setProperty("--cursor-room", `${(right ? scale.width - x : x) - 8}px`);
    for (const { el, hoverValue, v } of st.readouts) {
      const parts = [];
      const end = m.recordedTo;
      const w = valueAt(v.written, at, end, v.gaps.written);
      const sv = valueAt(v.sampled, at, end, v.gaps.sampled);
      if (w) parts.push(readoutText("sent", w, v.info, c.t));
      if (sv) parts.push(readoutText("seen", sv, v.info, c.t));
      const values = parts.join(" · ");
      el.title = el.textContent = values;
      hoverValue.textContent = values || "—";
    }
    const time = c.$("cursor-time");
    const atText = fmtMs(Number(at.toPrecision(6)));
    let timeText = st.pinned ? c.t("chart.cursorPinned", { at: atText }) : c.t("chart.cursor", { at: atText });
    if (st.refCursor !== null) {
      const diff = Number((at - st.refCursor).toPrecision(6));
      const sign = diff > 0 ? "+" : "";
      timeText = c.t("chart.cursorDelta", { at: timeText, delta: `${sign}${fmtMs(diff)}` });
    }
    if (time) time.title = time.textContent = timeText;
    const active = m.steps.filter((step) => {
      if (!isNum(step.start_ms)) return false;
      const e = [step.end_ms, step.at_ms].filter(isNum).reduce((a, b) => Math.max(a, b), step.start_ms);
      return at >= step.start_ms && (at <= e || step.status === "unfinished");
    });
    const steps = c.$("cursor-steps");
    if (steps) {
      steps.title = steps.textContent = active.map((step) => `#${step.index} ${step.kind} (${c.statusWord(step.status)})`).join(", ");
    }
    const evReadout = c.$("cursor-events");
    if (evReadout) {
      const atEvents = m.events.filter((ev) => Math.abs(ev.atMs - at) < 1e-6);
      evReadout.title = evReadout.textContent = atEvents.map((ev) => `${ev.participant} [${ev.level}]: ${ev.text}`).join(" · ");
    }
    const inspected = hoveredStep ?? (hoveredStep === void 0 ? stepOf(c, st.step) : null);
    updateStepDetails(c, inspected ?? active.find((step) => isObject(step.watch)) ?? active[0]);
    syncEcuEventsCursor(c);
    syncCanFramesCursor(c);
  }
  function moveCursor(c, at, hoveredStep) {
    const changed = at !== c.state.cursor;
    c.state.cursor = at;
    updateCursor(c, hoveredStep);
    if (changed) c.emit("cursorchange", { cursor: at });
  }
  function renderChart(c) {
    const m = c.state.model;
    if (!m || !c.state.view) return;
    const width = plotWidth(c);
    c.state.width = width;
    const scale = makeScale(c.state.view[0], c.state.view[1], width);
    c.state.readouts = [];
    const chart = c.$("chart");
    if (!chart) return;
    chart.removeAttribute("data-hover");
    chart.removeAttribute("data-pinned-hover");
    const redraw = () => renderChart(c);
    renderParticipants(c, m, redraw);
    renderHiddenVars(c, redraw);
    const children = [axisLane(c, m, scale)];
    const { inputs, others, groups, missing } = lanesToDraw(c, m);
    const note = c.$("chart-note");
    if (note) {
      const names = [...m.inputs, ...m.others].map((v) => v.name);
      note.hidden = missing.length === 0;
      note.textContent = missing.length ? c.t("chart.noMatch", {
        names: missing.join(", "),
        have: names.slice(0, 5).join(", ") + (names.length > 5 ? ", …" : "")
      }) : "";
    }
    if (inputs.length) {
      if (groups) children.push(h("div", { class: "group", text: c.t("chart.inputs") }));
      children.push(...inputs.map((v) => variableLane(c, m, v, scale, redraw)));
    }
    if (others.length) {
      if (groups) {
        children.push(
          h("div", {
            class: "group",
            text: c.t(m.isManual ? "chart.recorded" : "chart.others")
          })
        );
      }
      children.push(...others.map((v) => variableLane(c, m, v, scale, redraw)));
    }
    if (m.steps.length > 0) {
      children.push(
        stepLane(c, m, scale, {
          onFocusCluster: (clusterAt, stepIndex) => focusClusterImpl(c, clusterAt, stepIndex),
          onFocusStep: (stepIndex, opts) => focusStepImpl(c, stepIndex, opts)
        })
      );
    }
    if (m.events.length > 0) {
      children.push(
        eventsLane(c, m, scale, (atMs, opts) => {
          pinCursorImpl(c, atMs, opts);
        })
      );
    }
    chart.replaceChildren(
      ...children,
      h("div", {
        id: "cursor-line",
        class: `cursor-line${c.state.pinned ? " pinned" : ""}`,
        "aria-hidden": "true"
      }),
      h("div", { class: "hover-line", "aria-hidden": "true" }),
      h("div", { class: "ref-line", "aria-hidden": "true" })
    );
    const detailsEl = c.$("step-details");
    if (detailsEl) delete detailsEl.dataset["step"];
    const rangeEl = c.$("range");
    if (rangeEl) {
      rangeEl.textContent = c.t("chart.showing", {
        from: fmtMs(scale.t0),
        to: fmtMs(scale.t1),
        start: fmtMs(m.domain[0]),
        end: fmtMs(m.domain[1])
      });
    }
    const showFailureBtn = c.$("show-failure");
    if (showFailureBtn) showFailureBtn.hidden = !m.failure;
    const atLeft = scale.t0 <= m.domain[0] + 1e-6;
    const atRight = scale.t1 >= m.domain[1] - 1e-6;
    const panLeftBtn = c.$("pan-left");
    if (panLeftBtn) panLeftBtn.disabled = atLeft;
    const panRightBtn = c.$("pan-right");
    if (panRightBtn) panRightBtn.disabled = atRight;
    updateCursor(c);
  }
  function renderAll(c) {
    const m = c.state.model;
    if (!m) return;
    const pin = (atMs, opts) => {
      pinCursorImpl(c, atMs, opts);
    };
    renderHeader(c, m);
    renderSummary(c, m);
    renderParticipants(c, m, () => renderChart(c));
    renderTables(c, m, (st, scroll) => showStep(c, st, scroll));
    renderEcuEventsChrome(c, m, pin);
    renderCanFramesChrome(c, m, pin);
    renderChart(c);
  }
  function setView(c, view, noDraw) {
    const m = c.state.model;
    if (!m) return;
    const [d0, d1] = m.domain;
    let [t0, t1] = view;
    t0 = Math.max(d0, t0);
    t1 = Math.min(d1, t1);
    if (!(t1 > t0)) return;
    const changed = !c.state.view || c.state.view[0] !== t0 || c.state.view[1] !== t1;
    c.state.view = [t0, t1];
    if (noDraw) return;
    renderChart(c);
    const pin = (atMs, opts) => {
      pinCursorImpl(c, atMs, opts);
    };
    if (c.state.eventFilter.visibleOnly && m.events.length > 0) renderEcuEventsRows(c, pin);
    if (c.state.canFilter.visibleOnly && m.canFrames.length > 0) renderCanFramesRows(c, pin);
    if (changed) c.emit("viewchange", { from: t0, to: t1 });
  }
  function showStep(c, st, scroll, options) {
    const changed = (st ? st.index : null) !== c.state.step;
    c.state.step = st ? st.index : null;
    syncStepSelection(c);
    if (st && isNum(st.start_ms) && c.state.model) {
      const next = options?.preserveZoom ? stepFocusView(c.state.model, st, c.state.view, true) : stepViewFor(c.state.model, st);
      setView(c, next);
    } else {
      renderChart(c);
    }
    if (changed) c.emit("stepselect", { step: c.state.step });
    if (scroll) c.$("chart")?.scrollIntoView({ block: "nearest" });
  }
  function jumpToFailureImpl(c, options) {
    const m = c.state.model;
    const f = m?.failure;
    if (!m || !f) return false;
    const next = failureJumpView(m, c.state.view, options ?? { preserveZoom: true });
    const stepChanged = f.step.index !== c.state.step;
    const targetAt = isNum(f.at) ? f.at : isNum(f.step.start_ms) ? f.step.start_ms : null;
    const cursorChanged = targetAt !== null && targetAt !== c.state.cursor;
    c.state.step = f.step.index;
    c.state.selectedEventIndex = null;
    c.state.selectedCanIndex = null;
    if (targetAt !== null) {
      c.state.cursor = targetAt;
      c.state.pinned = true;
      c.state.pinnedCursor = targetAt;
    }
    syncStepSelection(c);
    setView(c, next);
    if (cursorChanged) c.emit("cursorchange", { cursor: c.state.cursor });
    if (stepChanged) c.emit("stepselect", { step: c.state.step });
    return true;
  }
  function focusStepImpl(c, index, options) {
    const m = c.state.model;
    const st = stepOf(c, index);
    if (!m || !st) return false;
    const preserve = Boolean(options?.preserveZoom);
    const targetAt = st.status === "failed" ? isObject(st.failed) && isNum(st.failed.at_ms) ? st.failed.at_ms : isNum(st.at_ms) ? st.at_ms : st.start_ms ?? null : isNum(st.start_ms) ? st.start_ms : isNum(st.at_ms) ? st.at_ms : null;
    const stepChanged = st.index !== c.state.step;
    const cursorChanged = targetAt !== null && targetAt !== c.state.cursor;
    c.state.step = st.index;
    c.state.selectedEventIndex = null;
    c.state.selectedCanIndex = null;
    if (targetAt !== null) {
      c.state.cursor = targetAt;
      c.state.pinned = true;
      c.state.pinnedCursor = targetAt;
    }
    syncStepSelection(c);
    if (isNum(st.start_ms)) setView(c, stepFocusView(m, st, c.state.view, preserve));
    else renderChart(c);
    if (cursorChanged) c.emit("cursorchange", { cursor: c.state.cursor });
    if (stepChanged) c.emit("stepselect", { step: c.state.step });
    return true;
  }
  function focusClusterImpl(c, clusterAt, stepIndex) {
    const m = c.state.model;
    const st = stepOf(c, stepIndex);
    if (!m || !st || !isNum(clusterAt) || !c.state.view) return false;
    const stepChanged = st.index !== c.state.step;
    const cursorChanged = clusterAt !== c.state.cursor;
    c.state.step = st.index;
    c.state.selectedEventIndex = null;
    c.state.selectedCanIndex = null;
    c.state.cursor = clusterAt;
    c.state.pinned = true;
    c.state.pinnedCursor = clusterAt;
    syncStepSelection(c);
    const [v0, v1] = c.state.view;
    const span = v1 - v0;
    const inView = clusterAt >= v0 + span * 0.02 && clusterAt <= v1 - span * 0.02;
    if (inView) {
      renderChart(c);
    } else {
      const [d0, d1] = m.domain;
      let t0 = clusterAt - span * 0.5;
      let t1 = t0 + span;
      if (t0 < d0) {
        t0 = d0;
        t1 = Math.min(d1, d0 + span);
      } else if (t1 > d1) {
        t1 = d1;
        t0 = Math.max(d0, d1 - span);
      }
      setView(c, [t0, Math.max(t1, t0 + 1e-9)]);
    }
    if (cursorChanged) c.emit("cursorchange", { cursor: c.state.cursor });
    if (stepChanged) c.emit("stepselect", { step: c.state.step });
    return true;
  }
  function pinCursorImpl(c, atMs, options) {
    const m = c.state.model;
    if (!m || !isNum(atMs) || !c.state.view) return false;
    const [d0, d1] = m.domain;
    const clamped = Math.min(d1, Math.max(d0, atMs));
    const prevCursor = c.state.cursor;
    const wasPinned = c.state.pinned;
    c.state.cursor = clamped;
    c.state.pinned = true;
    c.state.pinnedCursor = clamped;
    if (options && "eventIndex" in options) {
      c.state.selectedEventIndex = options.eventIndex ?? null;
    } else {
      c.state.selectedEventIndex = null;
    }
    if (options && "canIndex" in options) {
      c.state.selectedCanIndex = options.canIndex ?? null;
    } else {
      c.state.selectedCanIndex = null;
    }
    const [v0, v1] = c.state.view;
    if (clamped < v0 || clamped > v1) {
      const span = v1 - v0;
      let t0 = clamped - span * 0.5;
      let t1 = t0 + span;
      if (t0 < d0) {
        t0 = d0;
        t1 = Math.min(d1, d0 + span);
      } else if (t1 > d1) {
        t1 = d1;
        t0 = Math.max(d0, d1 - span);
      }
      setView(c, [t0, Math.max(t1, t0 + 1e-9)]);
    } else if (options?.flushedView) {
      renderChart(c);
      const pin = (ms, opts) => {
        pinCursorImpl(c, ms, opts);
      };
      if (c.state.eventFilter.visibleOnly && m.events.length > 0) renderEcuEventsRows(c, pin);
      if (c.state.canFilter.visibleOnly && m.canFrames.length > 0) renderCanFramesRows(c, pin);
      c.emit("viewchange", { from: v0, to: v1 });
    } else {
      updateCursor(c);
    }
    if (clamped !== prevCursor || !wasPinned) {
      c.emit("cursorchange", { cursor: c.state.cursor });
    }
    return true;
  }
  function attachChartPointer(c) {
    const chart = c.$("chart");
    if (!chart) return;
    let down = null;
    let downClientX = 0;
    let downPlotLeft = 0;
    let downStep = null;
    let downClusterAt = null;
    let downEventAt = null;
    let downShift = false;
    let panOrigin = null;
    let sel = null;
    let activeSvg = null;
    let activeHeight = 0;
    let capturedId = null;
    const plotOf = (target) => {
      const el = target;
      return el && typeof el.closest === "function" ? el.closest(".lane-plot") : null;
    };
    const xFromClient = (clientX, plotLeft) => Math.min(c.state.width, Math.max(0, clientX - plotLeft));
    const clearDrag = () => {
      chart.removeAttribute("data-panning");
      if (capturedId !== null) {
        try {
          chart.releasePointerCapture(capturedId);
        } catch {
        }
      }
      capturedId = null;
      down = null;
      downStep = null;
      downClusterAt = null;
      downEventAt = null;
      downShift = false;
      panOrigin = null;
      activeSvg = null;
      activeHeight = 0;
      if (sel) sel.remove();
      sel = null;
    };
    chart.addEventListener("pointerdown", (ev) => {
      const e = ev;
      if (e.button !== 0 || !c.state.model || !c.state.view) return;
      const plot = plotOf(e.target);
      if (!plot) return;
      const svg = typeof plot.querySelector === "function" ? plot.querySelector("svg") : null;
      if (!svg) return;
      chart.removeAttribute("data-hover");
      chart.removeAttribute("data-pinned-hover");
      const r = svg.getBoundingClientRect();
      downPlotLeft = r.left;
      downClientX = e.clientX;
      down = xFromClient(e.clientX, downPlotLeft);
      downShift = Boolean(e.shiftKey);
      panOrigin = downShift ? [c.state.view[0], c.state.view[1]] : null;
      activeSvg = svg;
      activeHeight = Number(svg.getAttribute("height")) || r.height || 0;
      if (downShift) chart.setAttribute("data-panning", "");
      const targetEl = e.target;
      const clusterEl = targetEl && typeof targetEl.closest === "function" ? targetEl.closest("[data-cluster-at]") : null;
      downClusterAt = clusterEl ? parseNumber(clusterEl.dataset["clusterAt"]) : null;
      const eventEl = targetEl && typeof targetEl.closest === "function" ? targetEl.closest("[data-event-at]") : null;
      downEventAt = eventEl ? parseNumber(eventEl.dataset["eventAt"]) : null;
      const stepEl = targetEl && typeof targetEl.closest === "function" ? targetEl.closest("[data-step]") : null;
      downStep = stepEl ? stepOf(c, Number(stepEl.dataset["step"])) ?? null : null;
      if (typeof chart.setPointerCapture === "function") {
        chart.setPointerCapture(e.pointerId);
        capturedId = e.pointerId;
      }
    });
    chart.addEventListener("pointermove", (ev) => {
      const e = ev;
      if (!c.state.model || !c.state.view) return;
      if (down !== null && downShift && panOrigin) {
        const dx = e.clientX - downClientX;
        if (Math.abs(dx) > 2) {
          const span = panOrigin[1] - panOrigin[0];
          const delta = -(dx / Math.max(1, c.state.width)) * span;
          setView(c, panView(c.state.model.domain, panOrigin, delta));
        }
        return;
      }
      if (down !== null) {
        const x2 = xFromClient(e.clientX, downPlotLeft);
        if (!downShift && Math.abs(x2 - down) > 4 && activeSvg) {
          if (!sel) sel = s("rect", { class: "selection", y: 0, height: activeHeight }, activeSvg);
          sel.setAttribute("x", String(Math.min(x2, down)));
          sel.setAttribute("width", String(Math.abs(x2 - down)));
        }
        return;
      }
      const plot = plotOf(e.target);
      if (!plot) {
        chart.removeAttribute("data-hover");
        chart.removeAttribute("data-pinned-hover");
        return;
      }
      const svg = typeof plot.querySelector === "function" ? plot.querySelector("svg") : null;
      if (!svg) return;
      const x = xFromClient(e.clientX, svg.getBoundingClientRect().left);
      if (e.pointerType === "mouse") {
        if (c.state.pinned) {
          chart.setAttribute("data-pinned-hover", "");
          chart.style.setProperty("--hover-x", `${x}px`);
          return;
        }
        chart.setAttribute("data-hover", "");
      }
      if (!c.state.pinned) {
        const scale = makeScale(c.state.view[0], c.state.view[1], c.state.width);
        const targetEl = e.target;
        const stepEl = targetEl && typeof targetEl.closest === "function" ? targetEl.closest("[data-step]") : null;
        moveCursor(
          c,
          scale.t(x),
          stepEl ? stepOf(c, Number(stepEl.dataset["step"])) ?? null : null
        );
      }
    });
    chart.addEventListener("pointerleave", () => {
      chart.removeAttribute("data-hover");
      chart.removeAttribute("data-pinned-hover");
    });
    chart.addEventListener("pointerup", (ev) => {
      const e = ev;
      if (down === null || !c.state.model || !c.state.view) {
        clearDrag();
        return;
      }
      const x = xFromClient(e.clientX, downPlotLeft);
      const dx = e.clientX - downClientX;
      const dragged = Math.abs(dx) > 4;
      const savedDown = down;
      const savedShift = downShift;
      const savedOrigin = panOrigin;
      const savedStep = downStep;
      const savedClusterAt = downClusterAt;
      const savedEventAt = downEventAt;
      clearDrag();
      if (dragged) {
        if (savedShift && savedOrigin) {
          const span = savedOrigin[1] - savedOrigin[0];
          const delta = -(dx / Math.max(1, c.state.width)) * span;
          setView(c, panView(c.state.model.domain, savedOrigin, delta));
        } else {
          const scale2 = makeScale(c.state.view[0], c.state.view[1], c.state.width);
          setView(c, [scale2.t(Math.min(x, savedDown)), scale2.t(Math.max(x, savedDown))]);
        }
        return;
      }
      const scale = makeScale(c.state.view[0], c.state.view[1], c.state.width);
      const tVal = scale.t(x);
      if (savedShift) {
        if (c.state.refCursor !== null && Math.abs(scale.x(c.state.refCursor) - x) <= 6) {
          c.state.refCursor = null;
        } else {
          c.state.refCursor = tVal;
        }
        updateCursor(c);
      } else if (savedClusterAt !== null && savedStep) {
        c.state.selectedEventIndex = null;
        c.state.selectedCanIndex = null;
        focusClusterImpl(c, savedClusterAt, savedStep.index);
      } else if (savedEventAt !== null) {
        const firstEv = c.state.model.events.find((evItem) => evItem.atMs === savedEventAt);
        pinCursorImpl(c, savedEventAt, { eventIndex: firstEv ? firstEv.index : null });
      } else if (savedStep) {
        c.state.selectedEventIndex = null;
        c.state.selectedCanIndex = null;
        const targetAt = savedStep.status === "failed" ? savedStep.failed?.at_ms ?? savedStep.at_ms ?? savedStep.start_ms : savedStep.start_ms ?? savedStep.at_ms;
        if (isNum(targetAt)) {
          c.state.pinned = true;
          c.state.pinnedCursor = targetAt;
          moveCursor(c, targetAt, savedStep);
        } else {
          syncEcuEventsCursor(c);
          syncCanFramesCursor(c);
        }
        showStep(c, savedStep, false, { preserveZoom: true });
      } else {
        c.state.selectedEventIndex = null;
        c.state.selectedCanIndex = null;
        c.state.pinned = true;
        c.state.pinnedCursor = tVal;
        moveCursor(c, tVal);
      }
    });
    chart.addEventListener("pointercancel", clearDrag);
    chart.addEventListener("dblclick", (e) => {
      if (c.state.model && plotOf(e.target)) setView(c, c.state.model.domain);
    });
  }
  function attachControls(c) {
    attachChartPointer(c);
    c.$("show-failure")?.addEventListener(
      "click",
      () => jumpToFailureImpl(c, { preserveZoom: true })
    );
    c.$("show-all")?.addEventListener("click", () => {
      if (c.state.model) setView(c, c.state.model.domain);
    });
    c.$("zoom-out")?.addEventListener("click", () => {
      if (!c.state.view) return;
      const [t0, t1] = c.state.view;
      const half = t1 - t0;
      setView(c, [t0 - half / 2, t1 + half / 2]);
    });
    c.$("pan-left")?.addEventListener("click", () => {
      if (!c.state.model || !c.state.view) return;
      const span = c.state.view[1] - c.state.view[0];
      setView(c, panView(c.state.model.domain, c.state.view, -span * 0.25));
    });
    c.$("pan-right")?.addEventListener("click", () => {
      if (!c.state.model || !c.state.view) return;
      const span = c.state.view[1] - c.state.view[0];
      setView(c, panView(c.state.model.domain, c.state.view, span * 0.25));
    });
    c.$("unpin-cursor")?.addEventListener("click", () => {
      c.state.pinned = false;
      c.state.pinnedCursor = null;
      c.state.selectedEventIndex = null;
      c.state.selectedCanIndex = null;
      updateCursor(c);
    });
    c.$("clear-ref")?.addEventListener("click", () => {
      c.state.refCursor = null;
      updateCursor(c);
    });
    const chart = c.$("chart");
    if (!chart) return;
    chart.addEventListener(
      "wheel",
      (ev) => {
        const e = ev;
        if (!c.state.model || !c.state.view) return;
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const [t0, t1] = c.state.view;
        const plot = typeof chart.querySelector === "function" ? chart.querySelector(".lane-plot") : null;
        let anchor = c.state.cursor ?? (t0 + t1) / 2;
        if (plot && c.state.width > 0) {
          const r = plot.getBoundingClientRect();
          const px = Math.min(c.state.width, Math.max(0, e.clientX - r.left));
          anchor = makeScale(t0, t1, c.state.width).t(px);
        }
        const k = e.deltaY > 0 ? 1.25 : 0.8;
        const nextSpan = Math.max(1e-6, (t1 - t0) * k);
        const ratio = (anchor - t0) / Math.max(1e-9, t1 - t0);
        setView(c, [anchor - nextSpan * ratio, anchor + nextSpan * (1 - ratio)]);
      },
      { passive: false }
    );
    chart.addEventListener("keydown", (ev) => {
      const e = ev;
      if (!c.state.model || !c.state.view) return;
      if (e.key === "Escape") {
        if (c.state.pinned || c.state.refCursor !== null) {
          e.preventDefault();
          c.state.pinned = false;
          c.state.pinnedCursor = null;
          c.state.refCursor = null;
          c.state.selectedEventIndex = null;
          c.state.selectedCanIndex = null;
          updateCursor(c);
        }
        return;
      }
      if (e.key === "+" || e.key === "=" || e.key === "-") {
        e.preventDefault();
        const [t0, t1] = c.state.view;
        const cur = c.state.cursor ?? (t0 + t1) / 2;
        const k = e.key === "-" ? 2 : 0.5;
        setView(c, [cur - (cur - t0) * k, cur + (t1 - cur) * k]);
        return;
      }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      chart.removeAttribute("data-hover");
      const stepT = (c.state.model.timeStep ?? (c.state.view[1] - c.state.view[0]) / 100) * (e.shiftKey ? 10 : 1);
      const curT = c.state.cursor ?? c.state.view[0];
      const next = Math.min(
        c.state.view[1],
        Math.max(c.state.view[0], curT + (e.key === "ArrowLeft" ? -stepT : stepT))
      );
      c.state.selectedEventIndex = null;
      c.state.selectedCanIndex = null;
      if (c.state.pinned) c.state.pinnedCursor = next;
      moveCursor(c, next);
    });
    let lastWidth = 0;
    new ResizeObserver(() => {
      const w = chart.clientWidth;
      if (c.state.model && w !== lastWidth) {
        lastWidth = w;
        renderChart(c);
      }
    }).observe(chart);
  }

  // src/bands.ts
  function rhsSampleSegments(rhsVar, from, to, mode) {
    if (!rhsVar || !rhsVar.sampled || !rhsVar.sampled.t.length) return [];
    const s2 = rhsVar.sampled;
    const gap = rhsVar.gaps && rhsVar.gaps.sampled && rhsVar.gaps.sampled.before > rhsVar.gaps.sampled.from ? rhsVar.gaps.sampled : null;
    const n = s2.t.length;
    const instant = to === from;
    const segs = [];
    for (let i = 0; i < n; i++) {
      const tStart = s2.t[i];
      const tNext = i + 1 < n ? s2.t[i + 1] : null;
      const val = s2.v[i];
      if (val === null || val === void 0) continue;
      if (mode === "during" && tStart < from) continue;
      if (gap && tStart >= gap.from && tStart < gap.before) continue;
      let rawEnd = tNext !== null ? tNext : Math.max(to, s2.lastMs ?? tStart, tStart);
      if (gap && tStart < gap.from && rawEnd > gap.from) rawEnd = gap.from;
      if (instant) {
        if (gap && from >= gap.from && from < gap.before) continue;
        const active = tStart <= from && (tNext === null ? from <= rawEnd : from < rawEnd);
        if (active) segs.push({ from, to, value: val, atEnd: true });
      } else {
        const coversTo = !(gap && to >= gap.from && to < gap.before) && tStart <= to && (tNext === null ? to <= rawEnd : to < rawEnd);
        const a = Math.max(tStart, from);
        const b = Math.min(rawEnd, to);
        if (b > a) segs.push({ from: a, to: b, value: val, atEnd: coversTo });
        else if (tStart === to && coversTo) segs.push({ from: to, to, value: val, atEnd: true });
      }
    }
    return segs;
  }
  function intersectNumeric(resolved, info) {
    let lo = -Infinity;
    let loOpen = false;
    let hi = Infinity;
    let hiOpen = false;
    let hasBound = false;
    const excluded = [];
    for (const r of resolved) {
      if (!isNum(r.value)) return null;
      if (r.op === "ge") {
        hasBound = true;
        if (r.value > lo) {
          lo = r.value;
          loOpen = false;
        }
      } else if (r.op === "gt") {
        hasBound = true;
        if (r.value > lo || r.value === lo && !loOpen) {
          lo = r.value;
          loOpen = true;
        }
      } else if (r.op === "le") {
        hasBound = true;
        if (r.value < hi) {
          hi = r.value;
          hiOpen = false;
        }
      } else if (r.op === "lt") {
        hasBound = true;
        if (r.value < hi || r.value === hi && !hiOpen) {
          hi = r.value;
          hiOpen = true;
        }
      } else if (r.op === "eq") {
        hasBound = true;
        if (r.value > lo) {
          lo = r.value;
          loOpen = false;
        }
        if (r.value < hi) {
          hi = r.value;
          hiOpen = false;
        }
      } else if (r.op === "near") {
        if (!isNum(r.tolerance) || r.tolerance < 0) return null;
        hasBound = true;
        const nLo = r.value - r.tolerance;
        const nHi = r.value + r.tolerance;
        if (nLo > lo) {
          lo = nLo;
          loOpen = false;
        }
        if (nHi < hi) {
          hi = nHi;
          hiOpen = false;
        }
      } else if (r.op === "ne") {
        if (!excluded.includes(r.value)) excluded.push(r.value);
      }
    }
    if (lo > hi) return null;
    if (lo === hi && (loOpen || hiOpen || excluded.includes(lo))) return null;
    if (info && info.type === "integer" && (lo !== -Infinity || hi !== Infinity)) {
      const intLo = lo === -Infinity ? -Infinity : loOpen ? Math.floor(lo) + 1 : Math.ceil(lo);
      const intHi = hi === Infinity ? Infinity : hiOpen ? Math.ceil(hi) - 1 : Math.floor(hi);
      if (intLo > intHi) return null;
      if (intLo === intHi && excluded.includes(intLo)) return null;
      if (Number.isSafeInteger(intLo) && Number.isSafeInteger(intHi) && intHi - intLo < excluded.length) {
        let allExcluded = true;
        for (let k = intLo; k <= intHi; k++) {
          if (!excluded.includes(k)) {
            allExcluded = false;
            break;
          }
        }
        if (allExcluded) return null;
      }
    }
    return { discrete: false, lo, loOpen, hi, hiOpen, hasBound, excluded, resolved };
  }
  function intersectDiscrete(resolved, info) {
    let required;
    const forbidden = [];
    for (const r of resolved) {
      if (r.value === null || r.value === void 0) return null;
      if (r.op === "eq") {
        if (required !== void 0 && required !== r.value) return null;
        required = r.value;
      } else if (r.op === "ne") {
        if (!forbidden.includes(r.value)) forbidden.push(r.value);
      }
    }
    if (required !== void 0 && forbidden.includes(required)) return null;
    if (required === void 0) {
      if (info && info.type === "bool" && forbidden.includes(false) && forbidden.includes(true))
        return null;
      if (info && info.type === "enum" && Array.isArray(info.items) && info.items.length > 0 && info.items.every((item) => item && forbidden.includes(item.value)))
        return null;
    }
    return {
      discrete: true,
      value: required !== void 0 ? required : null,
      excluded: forbidden,
      resolved
    };
  }
  function sameSlice(a, b) {
    if (a.discrete !== b.discrete || a.to !== b.from) return false;
    if (a.discrete && b.discrete) {
      if (a.value !== b.value || a.excluded.length !== b.excluded.length) return false;
      return a.excluded.every((x, i) => x === b.excluded[i]);
    }
    if (a.discrete || b.discrete) return false;
    if (a.lo !== b.lo || a.loOpen !== b.loOpen || a.hi !== b.hi || a.hiOpen !== b.hiOpen || a.hasBound !== b.hasBound || a.excluded.length !== b.excluded.length || a.resolved.length !== b.resolved.length)
      return false;
    return a.excluded.every((x, i) => x === b.excluded[i]) && a.resolved.every(
      (r, i) => r.op === b.resolved[i].op && r.value === b.resolved[i].value && r.tolerance === b.resolved[i].tolerance
    );
  }
  function resolveBandSlices(compare, from, to, mode, info, byName) {
    if (!compare.length) return [];
    const discrete = Boolean(info && (info.type === "bool" || info.type === "enum"));
    const sources = compare.map((c) => {
      const target = compareTarget(c);
      if (!target) return { c, segs: null };
      return {
        c,
        segs: rhsSampleSegments(byName ? byName.get(target) : null, from, to, mode)
      };
    });
    if (sources.some((src) => src.segs && src.segs.length === 0)) return [];
    const intervals = [];
    if (to === from) {
      intervals.push([from, to]);
    } else {
      const pts = /* @__PURE__ */ new Set([from, to]);
      for (const src of sources) {
        if (!src.segs) continue;
        for (const seg of src.segs) {
          pts.add(seg.from);
          pts.add(seg.to);
        }
      }
      const ts = [...pts].sort((a, b) => a - b);
      for (let i = 0; i + 1 < ts.length; i++) {
        if (ts[i + 1] > ts[i]) intervals.push([ts[i], ts[i + 1]]);
      }
      const hasTerminalPoint = sources.some(
        (src) => src.segs && src.segs.some((sg) => sg.from === to && sg.to === to)
      );
      if (hasTerminalPoint) intervals.push([to, to]);
    }
    const slices = [];
    for (const [a, b] of intervals) {
      const resolved = [];
      let missing = false;
      for (const src of sources) {
        let val;
        if (!src.segs) {
          val = src.c.value;
        } else {
          const seg = b > a ? src.segs.find((sg) => sg.from <= a && sg.to >= b) : src.segs.find((sg) => sg.atEnd && sg.from <= a && sg.to >= b);
          if (!seg) {
            missing = true;
            break;
          }
          val = seg.value;
        }
        resolved.push({
          op: src.c.op,
          value: val,
          tolerance: src.c.op === "near" && isNum(src.c.tolerance) ? src.c.tolerance : null
        });
      }
      if (missing) continue;
      const body = discrete ? intersectDiscrete(resolved, info) : intersectNumeric(resolved, info);
      if (!body) continue;
      const slice = { from: a, to: b, ...body };
      const prev = slices[slices.length - 1];
      if (prev && sameSlice(prev, slice)) prev.to = slice.to;
      else slices.push(slice);
    }
    return slices;
  }
  function resolveLimitValue(compare, slices) {
    const last = slices.length ? slices[slices.length - 1] : null;
    if (last && !last.discrete) {
      if (last.resolved.length && isNum(last.resolved[0].value)) return last.resolved[0].value;
      const num = last.resolved.find((r) => isNum(r.value));
      if (num && isNum(num.value)) return num.value;
      if (isNum(last.lo) && isNum(last.hi)) return (last.lo + last.hi) / 2;
      if (isNum(last.lo)) return last.lo;
      if (isNum(last.hi)) return last.hi;
    }
    for (const c of compare) {
      if (isNum(c.value)) return c.value;
    }
    return null;
  }
  function watchBands(step, variable, recordedTo, byName, tr = t) {
    const w = step.watch;
    if (!isObject(w) || !Array.isArray(w.conditions) || !isNum(w.from_ms))
      return { bands: [], notes: [] };
    const bands = [];
    const notes = [];
    const failedConditions = isObject(step.failed) && Array.isArray(step.failed.conditions) ? step.failed.conditions.map((c) => c && c.condition) : [];
    const targetVar = byName ? byName.get(variable) : null;
    w.conditions.forEach((c, index) => {
      if (!isObject(c) || c.variable !== variable) return;
      if (!knows(KNOWN.mode, w.mode)) {
        notes.push(tr("band.unknownMode", { step: step.index, mode: w.mode }));
        return;
      }
      const compare = Array.isArray(c.compare) ? c.compare.filter(isObject) : [];
      const unknownOp = compare.find((x) => !knows(KNOWN.op, x.op));
      if (unknownOp) {
        notes.push(tr("band.unknownOp", { step: step.index, op: unknownOp.op }));
        return;
      }
      const from = w.from_ms;
      let to = isNum(w.to_ms) ? w.to_ms : from;
      let limit = null;
      const until = to;
      if (w.mode === "once") {
        limit = isNum(w.to_ms) ? w.to_ms : null;
        if (step.status === "passed" && isNum(step.at_ms)) to = step.at_ms;
        else if (step.status === "failed" && isObject(step.failed) && isNum(step.failed.at_ms))
          to = step.failed.at_ms;
      } else if (w.mode === "during" || w.mode === "always") {
        if (step.status === "failed" && isObject(step.failed) && isNum(step.failed.at_ms))
          to = Math.min(to, step.failed.at_ms);
        if (isNum(recordedTo)) to = Math.min(to, recordedTo);
      }
      const bandTo = Math.max(to, from);
      const dynamic = compare.some((x) => compareTarget(x) !== null);
      const slices = resolveBandSlices(
        compare,
        from,
        bandTo,
        w.mode,
        targetVar && targetVar.info,
        byName
      );
      bands.push({
        step: step.index,
        condition: index,
        mode: w.mode,
        from,
        to: bandTo,
        until: Math.max(until, from),
        limit,
        limitValue: resolveLimitValue(compare, slices),
        compare,
        dynamic,
        slices,
        status: knows(KNOWN.stepStatus, step.status) ? step.status : "unknown",
        failed: failedConditions.includes(index)
      });
    });
    return { bands, notes };
  }

  // src/reader.ts
  function readTimeline(input, name, tr = t) {
    const label = name ? tr("file.named", { name }) : tr("file.this");
    const how = tr("file.howToWrite");
    let data = input;
    if (typeof input === "string") {
      try {
        data = JSON.parse(input);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { error: tr("read.notJson", { label, error: msg, how }) };
      }
    }
    if (!isObject(data) || !("vehicle_sil_timeline" in data)) {
      return { error: tr("read.notTimeline", { label, how }) };
    }
    if (data["vehicle_sil_timeline"] !== FORMAT) {
      const by = typeof data["vehicle_sil"] === "string" ? tr("read.writtenBy", { version: data["vehicle_sil"] }) : "";
      const format = JSON.stringify(data["vehicle_sil_timeline"]);
      return { error: tr("read.otherFormat", { label, format, by, known: FORMAT }) };
    }
    if (data["stage"] !== "run") {
      return { error: tr("read.otherStage", { label, stage: JSON.stringify(data["stage"]) }) };
    }
    if (data["scenario"] !== null && !isObject(data["scenario"])) {
      return { error: tr("read.noScenario", { label, how }) };
    }
    for (const key of ["variables", "steps", "series"]) {
      const arr = data[key];
      if (!Array.isArray(arr)) {
        return { error: tr("read.noArray", { label, key, how }) };
      }
      const bad = arr.findIndex((item) => !isObject(item));
      if (bad >= 0) {
        return { error: tr("read.notObject", { label, key, index: bad, how }) };
      }
    }
    const variables = data["variables"];
    if (variables.some((v) => typeof v["name"] !== "string")) {
      return { error: tr("read.noName", { label, how }) };
    }
    return { timeline: data };
  }
  function fitsType(value, type) {
    if (value === null || !knows(KNOWN.type, type)) return true;
    if (type === "bool") return typeof value === "boolean";
    if (type === "real") return isNum(value);
    return Number.isInteger(value);
  }
  function readSeries(s2, type, tr = t) {
    const what = tr("series.what", { source: s2.source });
    if (!Object.prototype.hasOwnProperty.call(KNOWN.encoding, s2.source)) {
      return { note: tr("series.unknownSource", { what, source: s2.source }) };
    }
    if (s2.encoding !== KNOWN.encoding[s2.source]) {
      return { note: tr("series.unknownEncoding", { what, encoding: s2.encoding }) };
    }
    if (!Array.isArray(s2.points)) return { note: tr("series.noPoints", { what }) };
    let ti = 0;
    let vi = 1;
    let bi = -1;
    if (Array.isArray(s2.columns)) {
      ti = s2.columns.indexOf("at_ms");
      vi = s2.columns.indexOf("value");
      bi = s2.columns.indexOf("base");
      if (ti < 0 || vi < 0) {
        return { note: tr("series.noColumns", { what }) };
      }
    }
    const times = [];
    const v = [];
    const base = bi >= 0 ? [] : null;
    const wrong = [];
    let rounded = 0;
    for (const p of s2.points) {
      if (!Array.isArray(p) || !isNum(p[ti])) {
        return { note: tr("series.badPoint", { what }) };
      }
      times.push(p[ti]);
      const value = p[vi] === void 0 ? null : p[vi];
      if (!fitsType(value, type)) {
        wrong.push([p[ti], value]);
        v.push(void 0);
      } else {
        if (type === "integer" && value !== null && !Number.isSafeInteger(value)) rounded++;
        v.push(value);
      }
      if (base) base.push(p[bi] === void 0 ? null : p[bi]);
    }
    const notes = [];
    if (wrong.length) {
      const [at, value] = wrong[0];
      notes.push(
        tr("series.wrongType", {
          count: wrong.length,
          what,
          words: tr(`type.${type}`),
          type,
          value: JSON.stringify(value),
          at: fmtMs(at)
        })
      );
    }
    if (rounded) {
      notes.push(tr("series.rounded", { count: rounded, what, max: Number.MAX_SAFE_INTEGER }));
    }
    return {
      notes,
      series: {
        source: s2.source,
        t: times,
        v,
        base,
        applied: null,
        notAppliedFrom: Number.isInteger(s2.not_applied_from) ? s2.not_applied_from : null,
        dithered: bi >= 0,
        beforeApplied: false,
        firstMs: isNum(s2.first_ms) ? s2.first_ms : null,
        lastMs: isNum(s2.last_ms) ? s2.last_ms : null,
        samples: Number.isInteger(s2.samples) ? s2.samples : null
      }
    };
  }
  function participantOf(name) {
    const dot = name.indexOf(".");
    return dot > 0 ? name.slice(0, dot) : name;
  }
  function gapOf(limits, variable, source) {
    if (!isObject(limits) || !Array.isArray(limits.dropped)) return null;
    const d = limits.dropped.find(
      (x) => isObject(x) && x.variable === variable && x.source === source
    );
    if (!d || !isNum(d.dropped_from_ms) || !isNum(d.dropped_before_ms)) return null;
    return { from: d.dropped_from_ms, before: d.dropped_before_ms, dropped: d.dropped };
  }

  // src/model.ts
  function failureOf(tl, byName, tr = t) {
    const step = tl.steps.find((s2) => s2.status === "failed");
    if (!step) return null;
    const f = isObject(step.failed) ? step.failed : null;
    const conditions = (f && Array.isArray(f.conditions) ? f.conditions : []).filter(isObject).map((c) => {
      const wc = isObject(step.watch) && Array.isArray(step.watch.conditions) ? step.watch.conditions[c.condition] : null;
      const variable = isObject(wc) ? wc.variable : null;
      const info = variable !== null ? byName.get(variable) : void 0;
      const compared = (Array.isArray(c.compared) ? c.compared : []).filter((rhs) => isObject(rhs)).map((rhs) => {
        const rhsName = nonEmptyString(rhs.variable);
        const rhsInfo = rhsName ? byName.get(rhsName) : null;
        const rhsVal = rhs.value === void 0 ? null : rhs.value;
        return {
          variable: rhsName,
          value: rhsVal,
          valueText: rhsVal === null ? null : fmtValue(rhsVal, rhsInfo && rhsInfo.info, true),
          sampleMs: isNum(rhs.sample_ms) ? rhs.sample_ms : null
        };
      });
      const entry = {
        variable,
        compare: isObject(wc) ? compareText(wc.compare, info && info.info, tr) : null,
        value: c.value,
        valueText: c.value === null || c.value === void 0 ? null : fmtValue(c.value, info && info.info, true),
        sampleMs: isNum(c.sample_ms) ? c.sample_ms : null,
        mode: isObject(step.watch) ? step.watch.mode : null
      };
      if (compared.length) entry.compared = compared;
      return entry;
    });
    const writes = (f && Array.isArray(f.writes) ? f.writes : []).map(
      (w, i) => {
        if (!isObject(w)) return null;
        const info = byName.get(w.variable);
        const point = Number.isInteger(w.point) ? w.point : null;
        return {
          variable: w.variable,
          at: isNum(w.at_ms) ? w.at_ms : null,
          value: w.value,
          valueText: w.value === null || w.value === void 0 ? tr("write.notComputed") : fmtValue(w.value, info && info.info, true),
          point,
          applied: w.applied === true ? true : w.applied === false ? false : null,
          pointDropped: point === null && isObject(tl.limits) && Array.isArray(tl.limits.dropped) && tl.limits.dropped.some(
            (d) => isObject(d) && d.variable === w.variable && d.source === "written"
          ),
          cause: f?.write === i
        };
      }
    );
    const known = writes.filter((w) => w !== null);
    const at = f && isNum(f.at_ms) ? f.at_ms : isNum(step.at_ms) ? step.at_ms : null;
    return {
      step,
      file: stepFile(step, tl.scenario?.file ?? null),
      name: nonEmptyString(step.name),
      callStack: Array.isArray(step.call_stack) ? step.call_stack.filter(isObject) : [],
      at,
      code: f && f.code || step.code || null,
      message: typeof step.message === "string" ? step.message : null,
      conditions,
      writes: known
    };
  }
  function appliedBefore(v, tl) {
    const series = v.written;
    if (!series) return false;
    const naf = series.notAppliedFrom;
    if (naf === null || naf < 1 || naf > series.t.length) return false;
    const i = naf - 1;
    if (series.applied && series.applied.get(i) === true) return true;
    if (tl.scenario?.status === "passed") return true;
    if (series.dithered || v.lines.some((l) => l.kind === "dither")) return false;
    const tVal = series.t[i];
    const of = v.lines.filter(
      (l) => isNum(l.from_ms) && l.from_ms <= tVal && (l.to_ms === null || isNum(l.to_ms) && tVal <= l.to_ms)
    );
    return of.length > 0 && of.every((l) => {
      const step = tl.steps.find((s2) => isObject(s2) && s2.index === l.step);
      return step !== void 0 && step.status === "passed";
    });
  }
  function buildModel(tl, tr = t) {
    const sc = isObject(tl.scenario) ? tl.scenario : null;
    const isManual = sc === null;
    const recordedTo = isNum(tl.recorded_to_ms) ? tl.recorded_to_ms : sc && isNum(sc.recorded_to_ms) ? sc.recorded_to_ms : null;
    const timeStep = isNum(tl.time_step_ms) && tl.time_step_ms > 0 ? tl.time_step_ms : null;
    const vars = [];
    const byName = /* @__PURE__ */ new Map();
    const addVar = (info) => {
      const v = {
        name: info.name,
        participant: typeof info.participant === "string" ? info.participant : participantOf(info.name),
        info,
        written: null,
        sampled: null,
        notes: [],
        bands: [],
        lines: [],
        marks: [],
        gaps: {},
        failing: false
      };
      vars.push(v);
      byName.set(v.name, v);
      return v;
    };
    tl.variables.forEach(addVar);
    const varOf = (name) => byName.get(name) || addVar({ name, type: "unknown", written: false, watched: false });
    for (const s2 of tl.series) {
      if (typeof s2.variable !== "string") continue;
      const v = varOf(s2.variable);
      const read = readSeries(s2, v.info.type, tr);
      if (read.note !== void 0) {
        v.notes.push(read.note);
        continue;
      }
      if (read.series.source === "written" && !v.written) v.written = read.series;
      else if (read.series.source === "sampled" && !v.sampled) v.sampled = read.series;
      else continue;
      v.notes.push(...read.notes);
      const gap = gapOf(tl.limits, s2.variable, s2.source);
      if (gap) v.gaps[s2.source] = gap;
    }
    for (const v of vars) {
      if (!knows(KNOWN.type, v.info.type) && (v.written || v.sampled)) {
        v.notes.push(tr("variable.unknownType", { type: v.info.type }));
      }
    }
    const lines = (Array.isArray(tl.lines) ? tl.lines : []).map((line, index) => isObject(line) ? { ...line, index } : null).filter((l) => l !== null);
    for (const line of lines)
      if (typeof line.variable === "string") varOf(line.variable).lines.push(line);
    for (const v of vars) {
      const dithers = v.lines.filter((l) => l.kind === "dither");
      dithers.forEach((l, i) => {
        l.until = i + 1 < dithers.length ? dithers[i + 1].from_ms ?? null : null;
      });
    }
    for (const step of tl.steps) {
      if (!isObject(step.watch) || !Array.isArray(step.watch.conditions)) continue;
      const names = new Set(step.watch.conditions.filter(isObject).map((c) => c.variable));
      for (const name of names) {
        if (typeof name !== "string") continue;
        const v = varOf(name);
        const { bands, notes } = watchBands(step, name, recordedTo, byName, tr);
        v.bands.push(...bands);
        v.notes.push(...notes);
      }
    }
    const failure = failureOf(tl, byName, tr);
    if (failure) {
      for (const c of failure.conditions) {
        if (typeof c.variable === "string") {
          const v = varOf(c.variable);
          v.failing = true;
          v.marks.push({
            kind: "condition",
            at: c.sampleMs ?? failure.at,
            value: c.value,
            text: c.valueText
          });
        }
        if (Array.isArray(c.compared)) {
          for (const rhs of c.compared) {
            if (typeof rhs.variable !== "string" || rhs.variable === "") continue;
            const rv = varOf(rhs.variable);
            rv.failing = true;
            const at = rhs.sampleMs ?? failure.at;
            const against = c.variable ?? "?";
            const dup = rv.marks.some(
              (mk) => mk.kind === "compared" && mk.at === at && mk.value === rhs.value && mk.against === against
            );
            if (!dup) {
              rv.marks.push({
                kind: "compared",
                at,
                value: rhs.value,
                text: rhs.valueText,
                against
              });
            }
          }
        }
      }
      for (const w of failure.writes) {
        if (typeof w.variable !== "string") continue;
        const v = varOf(w.variable);
        if (w.cause || w.applied !== true) v.failing = true;
        if (v.written && w.point !== null) {
          if (!v.written.applied) v.written.applied = /* @__PURE__ */ new Map();
          v.written.applied.set(w.point, w.applied);
        }
        v.marks.push({
          kind: "write",
          at: w.at ?? failure.at,
          value: w.value,
          applied: w.applied,
          sent: w.point !== null || w.pointDropped,
          cause: w.cause
        });
      }
    }
    for (const v of vars) if (v.written) v.written.beforeApplied = appliedBefore(v, tl);
    let end = recordedTo ?? 0;
    for (const step of tl.steps) {
      if (step.status === "not_run") continue;
      for (const tVal of [step.start_ms, step.at_ms, step.end_ms])
        if (isNum(tVal)) end = Math.max(end, tVal);
    }
    for (const l of lines)
      for (const tVal of [l.from_ms, l.to_ms]) if (isNum(tVal)) end = Math.max(end, tVal);
    for (const v of vars) {
      for (const s2 of [v.written, v.sampled])
        if (s2 && s2.t.length) end = Math.max(end, s2.t[s2.t.length - 1]);
    }
    const margin = Math.max(timeStep ?? 0, end * 0.04, end > 0 ? 0 : 10);
    const domain = [0, end + margin];
    const inputs = vars.filter((v) => v.info.written === true || v.written && !v.info.watched);
    const others = vars.filter((v) => !inputs.includes(v));
    const findings = Array.isArray(tl.findings) ? tl.findings.filter((x) => isObject(x)) : [];
    const dropped = isObject(tl.limits) && Array.isArray(tl.limits.dropped) ? tl.limits.dropped.filter((x) => isObject(x)) : [];
    const rawEvents = Array.isArray(tl.events) ? tl.events : [];
    const events = [];
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      if (!isObject(ev) || !isNum(ev.at_ms)) continue;
      const level = nonEmptyString(ev.level) ?? "info";
      events.push({
        index: events.length,
        atMs: ev.at_ms,
        participant: typeof ev.participant === "string" ? ev.participant : "",
        level,
        text: typeof ev.text === "string" ? ev.text : ""
      });
      end = Math.max(end, ev.at_ms);
    }
    const eventsDropped = isObject(tl.limits) && Array.isArray(tl.limits.events_dropped) ? tl.limits.events_dropped.filter(
      (d) => isObject(d) && (isNum(d.dropped) && d.dropped > 0 || isNum(d.agent_dropped) && d.agent_dropped > 0)
    ) : [];
    const rawCanFrames = Array.isArray(tl.can_frames) ? tl.can_frames : [];
    const canFrames = [];
    for (let i = 0; i < rawCanFrames.length; i++) {
      const fr = rawCanFrames[i];
      if (!isObject(fr) || !isNum(fr.at_ms) || !isNum(fr.id)) continue;
      const id = Math.trunc(fr.id) >>> 0;
      const extended = Boolean(fr.extended);
      const dlc = isNum(fr.dlc) ? Math.trunc(fr.dlc) : 0;
      const data = typeof fr.data === "string" ? fr.data.toUpperCase() : "";
      const rtr = fr.rtr === true;
      const fd = fr.fd === true;
      const j1939 = extended ? decodeJ1939Id(id) : null;
      canFrames.push({
        index: canFrames.length,
        atMs: fr.at_ms,
        network: typeof fr.network === "string" ? fr.network : "",
        id,
        idHex: formatCanIdHex(id, extended),
        extended,
        dlc,
        data,
        dataSpaced: formatCanDataHex(data),
        rtr,
        fd,
        j1939
      });
      end = Math.max(end, fr.at_ms);
    }
    const canDropped = isObject(tl.limits) && Array.isArray(tl.limits.can_dropped) ? tl.limits.can_dropped.filter(
      (d) => isObject(d) && (isNum(d.dropped) && d.dropped > 0 || isNum(d.untimed_dropped) && d.untimed_dropped > 0)
    ) : [];
    const finalMargin = Math.max(timeStep ?? 0, end * 0.04, end > 0 ? 0 : 10);
    const finalDomain = [0, end + finalMargin];
    return {
      tl,
      isManual,
      name: sc ? nonEmptyString(sc.name) : null,
      caseName: sc ? nonEmptyString(sc.case) : null,
      status: sc ? sc.status : null,
      recordedTo,
      overAt: sc && isNum(sc.over_at_ms) ? sc.over_at_ms : null,
      timeStep,
      steps: tl.steps,
      simGroups: sameStartGroups(tl.steps),
      lines,
      vars,
      byName,
      inputs,
      others,
      failure,
      findings,
      dropped,
      events,
      eventGroups: groupEventsByTime(events),
      eventsDropped,
      canFrames,
      canDropped,
      late: findings.some((f) => f.code === "control-link-late-values"),
      domain: events.length > 0 || canFrames.length > 0 ? finalDomain : domain
    };
  }
  function variableChangedNear(v, at, windowMs, recordedTo = null) {
    if (!isNum(at)) return false;
    const from = at - windowMs;
    const to = isNum(recordedTo) && recordedTo > at ? Math.min(recordedTo, at + windowMs) : at;
    for (const series of [v.written, v.sampled]) {
      if (!series || !series.t.length) continue;
      for (let i = 0; i < series.t.length; i++) {
        const tVal = series.t[i];
        if (tVal < from || tVal > to) continue;
        if (i === 0 ? tVal > 0 : series.v[i] !== series.v[i - 1]) return true;
      }
    }
    return false;
  }
  function modelMetadata(model, file) {
    const f = model.failure;
    const related = /* @__PURE__ */ new Set();
    if (f) {
      for (const c of f.conditions) {
        if (typeof c.variable === "string") related.add(c.variable);
        if (Array.isArray(c.compared)) {
          for (const rhs of c.compared) {
            if (typeof rhs.variable === "string") related.add(rhs.variable);
          }
        }
      }
      for (const w of f.writes) {
        if (typeof w.variable === "string") related.add(w.variable);
      }
      if (isObject(f.step?.watch) && Array.isArray(f.step.watch.conditions)) {
        for (const wc of f.step.watch.conditions) {
          if (!isObject(wc)) continue;
          if (typeof wc.variable === "string") related.add(wc.variable);
          if (Array.isArray(wc.compare)) {
            for (const cmp of wc.compare) {
              const target = compareTarget(cmp);
              if (target) related.add(target);
            }
          }
        }
      }
      for (const l of model.lines) {
        if (l.step === f.step.index && typeof l.variable === "string") related.add(l.variable);
      }
      if (isNum(f.step.start_ms)) {
        const simAt = f.step.start_ms;
        const simStepIndices = new Set(
          model.steps.filter((st) => st.start_ms === simAt).map((st) => st.index)
        );
        for (const l of model.lines) {
          if (l.step !== null && l.step !== void 0 && simStepIndices.has(l.step) && typeof l.variable === "string")
            related.add(l.variable);
        }
        for (const v of model.vars) {
          if (v.written && v.written.t.includes(simAt)) related.add(v.name);
        }
      }
    }
    const nearWindow = Math.max(150, (model.timeStep ?? 10) * 15);
    return {
      file: file ?? null,
      manual: Boolean(model.isManual),
      scenario: model.name ?? null,
      status: model.status ?? "manual",
      start: model.domain[0],
      end: model.domain[1],
      recordedTo: model.recordedTo,
      stepCount: model.steps.length,
      eventCount: model.events.length,
      canFrameCount: model.canFrames.length,
      failure: f ? {
        step: f.step.index,
        at: f.at,
        name: f.name,
        text: typeof f.step.text === "string" ? f.step.text : "",
        message: f.message,
        conditions: f.conditions.map((c) => ({
          variable: c.variable,
          compare: c.compare,
          valueText: c.valueText,
          sampleMs: c.sampleMs,
          compared: Array.isArray(c.compared) ? c.compared.map((rhs) => ({
            variable: rhs.variable,
            valueText: rhs.valueText,
            sampleMs: rhs.sampleMs
          })) : []
        })),
        writes: f.writes.map((w) => ({
          variable: w.variable,
          at: w.at,
          valueText: w.valueText,
          applied: w.applied,
          cause: w.cause
        }))
      } : null,
      variables: model.vars.map((v) => ({
        name: v.name,
        participant: v.participant,
        type: typeof v.info.type === "string" ? v.info.type : "unknown",
        causality: typeof v.info.causality === "string" ? v.info.causality : null,
        unit: typeof v.info.unit === "string" ? v.info.unit : "",
        written: Boolean(v.info.written || v.written),
        watched: Boolean(v.info.watched),
        recorded: Boolean(v.info.recorded),
        failing: v.failing,
        relatedToFailure: v.failing || related.has(v.name),
        changedNearFailure: f && isNum(f.at) ? variableChangedNear(v, f.at, nearWindow, model.recordedTo) : false
      }))
    };
  }

  // src/loader.ts
  var TOKEN_KEY = "vehicle-sil-gui-token";
  function storedToken() {
    try {
      return window.sessionStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  }
  function serverMessage(body) {
    try {
      const parsed = JSON.parse(body);
      const message = parsed?.error?.message;
      return typeof message === "string" ? message : "";
    } catch {
      return "";
    }
  }
  function fileName(header) {
    const match = /filename="([^"\\]+)"/.exec(header ?? "");
    return match ? match[1] : null;
  }
  function showError(c, say, status, keep, again) {
    const message = typeof say === "function" ? say() : say;
    c.error = keep ? null : { say, status };
    if (!keep) {
      c.input = null;
      c.inputName = null;
    }
    const box = c.$("error");
    if (box) {
      box.replaceChildren(h("strong", { text: c.t("page.cannotShow") }), message);
      box.hidden = false;
    }
    c.state.model = null;
    c.state.file = null;
    c.state.readouts = [];
    const viewEl = c.$("view");
    if (viewEl) viewEl.hidden = true;
    const titleEl = c.$("title");
    if (titleEl) titleEl.textContent = c.t("page.title");
    c.$("facts")?.replaceChildren();
    if (!again) c.emit("error", { message, status: status ?? null }, true);
  }
  function clearError(c) {
    c.error = null;
    const box = c.$("error");
    if (box) box.hidden = true;
  }
  function load(c, input, name, again) {
    const read = readTimeline(input, name, c.t);
    if (read.error !== void 0) {
      showError(c, read.error, null, true, again);
      return;
    }
    clearError(c);
    const model = buildModel(read.timeline, c.t);
    const before = again && c.state.model ? c.state : null;
    c.state.model = model;
    c.state.file = name || null;
    if (before && c.state.view) {
      setView(c, c.state.view, true);
      c.state.step = model.steps.some((st) => st.index === c.state.step) ? c.state.step : null;
    } else {
      c.state.fit.clear();
      c.state.hidden.clear();
      c.state.hiddenVars.clear();
      c.state.pinned = false;
      c.state.pinnedCursor = null;
      c.state.refCursor = null;
      c.state.eventFilter = {
        participant: "",
        level: "",
        query: "",
        visibleOnly: false,
        showAll: false
      };
      c.state.selectedEventIndex = null;
      c.state.canFilter = {
        network: "",
        query: "",
        visibleOnly: false,
        showAll: false
      };
      c.state.selectedCanIndex = null;
      const o = c.options;
      c.state.view = initialView(model);
      c.state.cursor = isNum(o.cursor) ? o.cursor : null;
      c.state.step = model.steps.some((st) => st.index === o.step) ? o.step : null;
      const chosenStep = c.state.step !== null ? stepOf(c, c.state.step) : void 0;
      if (chosenStep && isNum(chosenStep.start_ms)) c.state.view = stepViewFor(model, chosenStep);
      if (isNum(o.from) || isNum(o.to))
        setView(c, [o.from ?? model.domain[0], o.to ?? model.domain[1]], true);
    }
    const viewEl = c.$("view");
    if (viewEl) viewEl.hidden = false;
    renderAll(c);
    if (!before) {
      c.emit("load", modelMetadata(model, c.state.file), true);
    }
  }
  function fromSrc(c, src) {
    const seq = ++c.loads;
    if (c.abort) c.abort.abort();
    c.abort = null;
    if (location.protocol === "file:") {
      showError(c, () => c.t("load.fileProtocol"));
      return;
    }
    let url;
    try {
      url = new URL(src, document.baseURI);
    } catch {
      showError(c, () => c.t("load.notAddress", { src }));
      return;
    }
    if (url.origin !== location.origin) {
      showError(c, () => c.t("load.otherOrigin", { origin: location.origin, other: url.origin }));
      return;
    }
    const o = c.options;
    const token = o.token ?? storedToken();
    const headers = {};
    for (const [k, v] of Object.entries(isObject(o.headers) ? o.headers : {}))
      if (typeof v === "string") headers[k] = v;
    if (token) headers["Authorization"] = `Bearer ${token}`;
    let name = url.pathname.split("/").pop() || url.pathname;
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    c.abort = abort;
    c.host.setAttribute("aria-busy", "true");
    const fresh = () => {
      if (c.abort === abort) c.abort = null;
      if (seq !== c.loads) return false;
      c.host.removeAttribute("aria-busy");
      return true;
    };
    fetch(url, {
      credentials: "same-origin",
      redirect: "manual",
      headers,
      signal: abort ? abort.signal : void 0
    }).then((r) => {
      if (r.type === "opaqueredirect") {
        throw Object.assign(new Error(), {
          say: () => c.t("load.redirected", { url: url.href })
        });
      }
      if (r.status === 401) {
        throw Object.assign(new Error(), {
          say: () => c.t("load.unauthorized"),
          status: 401
        });
      }
      if (!r.ok) {
        return r.text().then((body) => {
          const said = serverMessage(body);
          const say = () => c.t("load.http", { status: r.status, message: said });
          throw Object.assign(new Error(), { say, status: r.status });
        });
      }
      name = fileName(r.headers.get("Content-Disposition")) || name;
      return r.text();
    }).then(
      (text2) => {
        if (!fresh()) return;
        c.input = text2;
        c.srcName = name;
        c.inputName = c.host.fileName || name;
        load(c, text2, c.inputName);
      },
      (e) => {
        if (!fresh() || e && e.name === "AbortError") return;
        const alone = Boolean(e.say && (e.status === 401 || !e.status));
        const say = alone ? e.say : () => c.t("load.failed", { url: url.href, error: e.say ? e.say() : e.message });
        showError(c, say, e.status);
      }
    );
  }
  function stopLoad(c) {
    c.loads++;
    if (c.abort) c.abort.abort();
    c.abort = null;
    c.host.removeAttribute("aria-busy");
  }
  function clear(c) {
    stopLoad(c);
    c.input = null;
    c.inputName = null;
    c.state.model = null;
    c.state.file = null;
    c.state.readouts = [];
    clearError(c);
    const viewEl = c.$("view");
    if (viewEl) viewEl.hidden = true;
    const titleEl = c.$("title");
    if (titleEl) titleEl.textContent = c.t("page.title");
    c.$("facts")?.replaceChildren();
  }

  // timeline-virtual-styles:src/styles.ts
  var TIMELINE_STYLES = `
/* The look of <vehicle-sil-timeline> (viewer.js), inside its shadow root: nothing here reaches the page around it,
   and the page's CSS does not reach in. bundle.js puts this file into vehicle-sil-timeline.js.
   The colours: each is a public custom property --vst-<name> that a page sets on the element or on any element
   around it (:root, for example), else the default below. They are read here into private --_<name> and never set
   under their public names, so that a value from an ancestor reaches in (docs/gui.md lists them). light-dark()
   picks the light or dark colour by the element's color-scheme: theme="light" and theme="dark" set it, theme="auto"
   (no attribute) leaves the one it inherits from the page. The attributes theme, compact and hide are read here;
   the element's script reads compact too, for the sizes of the lanes. */
:host {
  --_bg: var(--vst-bg, light-dark(#f7f7f5, #131518));
  --_panel: var(--vst-panel, light-dark(#ffffff, #1b1e22));
  --_fg: var(--vst-fg, light-dark(#1b1d20, #e4e6e9));
  --_muted: var(--vst-muted, light-dark(#5c636b, #9aa1aa));
  --_border: var(--vst-border, light-dark(#d7dadd, #343940));
  --_grid: var(--vst-grid, light-dark(#e9ebed, #262a2f));
  --_sent: var(--vst-sent, light-dark(#1f5fc4, #79a8ff));
  --_seen: var(--vst-seen, light-dark(#0b7c70, #3cc4b1));
  --_base: var(--vst-base, light-dark(#8a5cc2, #b89af0));
  --_ok: var(--vst-ok, light-dark(#1b7a39, #5cc97c));
  --_ok-fill: var(--vst-ok-fill, light-dark(rgba(27, 122, 57, 0.12), rgba(92, 201, 124, 0.14)));
  --_bad: var(--vst-bad, light-dark(#c42525, #ff6f6f));
  --_bad-fill: var(--vst-bad-fill, light-dark(rgba(196, 37, 37, 0.13), rgba(255, 111, 111, 0.16)));
  --_bad-bg: var(--vst-bad-bg, light-dark(#fdf0ef, #2c1a1b));
  --_warn: var(--vst-warn, light-dark(#995400, #f0b04a));
  --_warn-fill: var(--vst-warn-fill, light-dark(rgba(214, 138, 0, 0.16), rgba(240, 176, 74, 0.16)));
  --_warn-bg: var(--vst-warn-bg, light-dark(#fdf6e8, #2a2317));
  --_ok-bg: var(--vst-ok-bg, light-dark(#eef7f0, #18261c));
  --_neutral: var(--vst-neutral, light-dark(#737a83, #8d949d));
  --_neutral-fill: var(
    --vst-neutral-fill,
    light-dark(rgba(115, 122, 131, 0.14), rgba(141, 148, 157, 0.16))
  );
  --_unrecorded: var(
    --vst-unrecorded,
    light-dark(rgba(110, 110, 110, 0.1), rgba(160, 160, 160, 0.08))
  );
  --_true: var(--vst-true, light-dark(#1f5fc4, #79a8ff));
  --_e0: var(--vst-e0, light-dark(#dfe6f3, #263248));
  --_e1: var(--vst-e1, light-dark(#e7dff3, #33284a));
  --_e2: var(--vst-e2, light-dark(#dff0ea, #1f3a33));
  --_cursor: var(--vst-cursor, light-dark(#3b3f45, #c9cdd2));
  --_selection: var(
    --vst-selection,
    light-dark(rgba(31, 95, 196, 0.15), rgba(121, 168, 255, 0.18))
  );

  display: block;
  overflow: auto;
  background: var(--_bg);
  color: var(--_fg);
  font:
    14px/1.45 system-ui,
    -apple-system,
    'Segoe UI',
    sans-serif;
}
:host([theme='light']) {
  color-scheme: light;
}
:host([theme='dark']) {
  color-scheme: dark;
}
:host([hidden]) {
  display: none;
}
:host([compact]) {
  font-size: 12px;
}
/* while src loads, the file shown before is dimmed and non-interactive */
:host([aria-busy='true']) #view {
  opacity: 0.6;
  pointer-events: none;
}
/* hide="<parts>": the parts a screen does without */
:host([hide~='header']) #head,
:host([hide~='summary']) #summary,
:host([hide~='toolbar']) #toolbar,
:host([hide~='help']) #help,
:host([hide~='tables']) #tables,
:host([hide~='steps']) :is(.lane.steps, #step-details),
:host([hide~='events']) :is(.lane.ecu-events, #ecu-events),
:host([hide~='can']) #can-frames,
:host([hide~='readout']) :is(.readout, .hover-readout),
:host([hide~='legend']) .legend .key {
  display: none !important;
}
:host([compact]) :is(.lane, .cursor-line, .hover-line, .ref-line) {
  --lane-head-width: 196px;
}
:host([compact]) .lane-head {
  padding: 2px 6px;
  line-height: 1.25;
}
:host([compact]) .lane-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
}
:host([compact]) .legend {
  gap: 1px 8px;
  font-size: 11px;
}
:host([compact]) .readout {
  min-height: 1.25em;
  font-size: 11.5px;
}
@container (max-width: 719px) {
  :host([compact]) :is(.lane, .cursor-line, .hover-line, .ref-line) {
    --lane-head-width: 132px;
  }
}
@container (max-width: 479px) {
  :host([compact]) :is(.cursor-line, .hover-line, .ref-line) {
    --lane-head-width: 0px;
  }
  :host([compact]) .lane {
    grid-template-columns: 1fr;
  }
  :host([compact]) .lane-head {
    border-right: none;
  }
}
* {
  box-sizing: border-box;
}
code,
.message {
  font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
  font-size: 0.92em;
}
/* The element's title is an h2, so that it sits under the h1 of the page around it; its parts use h3 and h4 */
h2 {
  font-size: 1.35rem;
  margin: 0 0 6px;
  overflow-wrap: anywhere;
}
h3 {
  font-size: 1.1rem;
  margin: 0 0 4px;
}
h4 {
  font-size: 0.95rem;
  margin: 10px 0 4px;
}
.muted {
  color: var(--_muted);
}
.small {
  font-size: max(12px, 0.85rem);
}
#head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  align-items: flex-start;
  justify-content: space-between;
  margin-bottom: 12px;
}
#head > div:first-child {
  min-width: 0;
  flex: 1 1 320px;
}
#facts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: center;
}
.fact {
  overflow-wrap: anywhere;
}
button {
  font: inherit;
  color: var(--_fg);
  background: var(--_panel);
  border: 1px solid var(--_border);
  border-radius: 6px;
  padding: 4px 10px;
  cursor: pointer;
}
button:hover {
  border-color: var(--_muted);
}
button:focus-visible,
#chart:focus-visible {
  outline: 2px solid var(--_sent);
  outline-offset: 2px;
}
button.link {
  border: none;
  background: none;
  padding: 0;
  color: var(--_sent);
  text-decoration: underline;
}
.badge {
  display: inline-block;
  padding: 0 8px;
  border-radius: 10px;
  font-weight: 600;
  border: 1px solid currentColor;
  white-space: nowrap;
}
.st-passed {
  color: var(--_ok);
}
.st-failed {
  color: var(--_bad);
}
.st-incomplete,
.st-unfinished {
  color: var(--_warn);
}
.st-not_run,
.st-skipped,
.st-unknown {
  color: var(--_neutral);
}
.banner {
  border: 1px solid var(--_border);
  border-left-width: 5px;
  border-radius: 6px;
  padding: 10px 14px;
  margin: 0 0 10px;
  background: var(--_panel);
  overflow-wrap: anywhere;
}
.banner.bad {
  border-color: var(--_bad);
  background: var(--_bad-bg);
}
.banner.bad h3 {
  color: var(--_bad);
}
.banner.ok {
  border-color: var(--_ok);
  background: var(--_ok-bg);
}
.banner.ok h3 {
  color: var(--_ok);
}
.banner.warn {
  border-color: var(--_warn);
  background: var(--_warn-bg);
}
.banner p {
  margin: 4px 0;
}
.banner ul {
  margin: 2px 0;
  padding-left: 20px;
}
.message {
  white-space: pre-wrap;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px !important;
}
table {
  border-collapse: collapse;
  width: 100%;
}
th,
td {
  text-align: left;
  vertical-align: top;
  padding: 3px 8px;
  border-bottom: 1px solid var(--_border);
}
th {
  font-weight: 600;
  color: var(--_muted);
}
td.num {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
table.writes {
  width: auto;
  max-width: 100%;
  background: var(--_panel);
}
tr.cause td {
  font-weight: 600;
}
tr.failed-row td {
  background: var(--_bad-fill);
}
.applied-true {
  color: var(--_ok);
}
.applied-false {
  color: var(--_bad);
}
.applied-null {
  color: var(--_warn);
}
.table-wrap {
  overflow-x: auto;
}
details {
  margin: 12px 0;
}
summary {
  font-weight: 600;
  cursor: pointer;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: center;
  margin: 8px 0;
}
#range {
  margin-right: auto;
}
.chip {
  border: 1px solid var(--_border);
  border-radius: 12px;
  padding: 1px 8px;
  cursor: pointer;
}
#chart {
  container-type: inline-size;
  position: relative;
  border: 1px solid var(--_border);
  border-radius: 6px;
  background: var(--_panel);
}
.lane,
.cursor-line,
.hover-line,
.ref-line {
  --lane-head-width: 220px;
}
.lane {
  display: grid;
  grid-template-columns: var(--lane-head-width) 1fr;
  border-bottom: 1px solid var(--_grid);
}
.lane.steps {
  border-top: 2px solid var(--_border);
  border-bottom: none;
}
.lane-head {
  padding: 4px 8px;
  border-right: 1px solid var(--_grid);
  min-width: 0;
  overflow-wrap: anywhere;
}
.lane-head-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 4px;
}
.lane-title {
  min-width: 0;
  flex: 1 1 auto;
}
.var-name {
  font-weight: 600;
}
:host([compact]) .var-name {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
button.lane-hide {
  flex: none;
  padding: 0 5px;
  min-width: 22px;
  line-height: 1.3;
  font-size: 13px;
  color: var(--_muted);
  background: transparent;
  border-color: transparent;
}
button.lane-hide:hover,
button.lane-hide:focus-visible {
  color: var(--_fg);
  background: var(--_bg);
  border-color: var(--_border);
}
.lane.failing .lane-head {
  box-shadow: inset 4px 0 0 var(--_bad);
}
.lane-plot {
  position: relative;
  min-width: 0;
  overflow: hidden;
  touch-action: none;
  cursor: crosshair;
}
.lane-plot.panning,
#chart[data-panning] .lane-plot {
  cursor: grabbing;
}
.lane.axis {
  position: sticky;
  top: 0;
  z-index: 3;
  background: var(--_panel);
}
.group {
  padding: 4px 8px;
  font-weight: 600;
  font-size: max(12px, 0.85rem);
  color: var(--_muted);
  background: var(--_bg);
  border-bottom: 1px solid var(--_grid);
}
@container (max-width: 719px) {
  :host(:not([compact])) :is(.cursor-line, .hover-line, .ref-line) {
    --lane-head-width: 0px;
  }
  :host(:not([compact])) .lane {
    grid-template-columns: 1fr;
  }
  :host(:not([compact])) .lane-head {
    border-right: none;
  }
}
#hidden-vars {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 0 0 8px;
  padding: 6px 10px;
  border: 1px solid var(--_border);
  border-radius: 6px;
  background: var(--_panel);
}
button.restore-chip {
  padding: 2px 8px;
  border-radius: 12px;
  font-size: 12px;
}
#step-details {
  min-height: 4.5em;
  max-height: 14em;
  margin-top: 8px;
  padding: 6px 10px;
  border: 1px solid var(--_border);
  border-radius: 6px;
  background: var(--_panel);
  overflow: auto;
  overflow-wrap: anywhere;
  scrollbar-gutter: stable;
}
.sim-banner {
  padding: 4px 8px;
  margin-bottom: 6px;
  border-radius: 4px;
  border-left: 3px solid var(--_warn);
  background: var(--_warn-bg);
  color: var(--_fg);
  font-weight: 600;
  font-size: max(12px, 0.85rem);
}
.sim-list {
  display: grid;
  gap: 6px;
}
.sim-item {
  padding: 4px 8px;
  border: 1px solid var(--_grid);
  border-radius: 4px;
}
.sim-item.selected {
  border-color: var(--_sent);
  background: var(--_selection);
}
.sim-item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
}
#chart-hint {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--_muted);
}
.detail-heading > span {
  margin-inline-start: 10px;
}
#step-details ul {
  margin: 0;
  padding-inline-start: 1.4em;
}
.var-name {
  font-weight: 600;
}
.var-name.failing {
  color: var(--_bad);
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  align-items: center;
}
.key::before {
  content: '';
  display: inline-block;
  width: 14px;
  height: 0;
  margin-right: 4px;
  vertical-align: middle;
  border-top: 2px solid var(--_sent);
}
.key.seen::before {
  border-top: 1.5px solid var(--_seen);
}
.key.base::before {
  border-top: 1.5px dashed var(--_base);
}
.key.not-applied::before {
  border-top: 2px dashed var(--_bad);
}
.key.not-known::before {
  border-top: 2px dotted var(--_warn);
}
.key.held::before {
  border-top: 4px solid var(--_neutral);
}
.readout {
  color: var(--_fg);
  font-variant-numeric: tabular-nums;
  min-height: 1.45em;
  overflow-wrap: anywhere;
}
#cursor-time,
#chart[data-hover] .lane-head .readout {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#cursor-time {
  font-variant-numeric: tabular-nums;
}
.hover-readout {
  position: absolute;
  bottom: 4px;
  display: none;
  width: max-content;
  max-width: var(--cursor-room);
  padding: 1px 6px;
  border: 1px solid var(--_border);
  border-radius: 4px;
  background: var(--_panel);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
}
.hover-readout strong {
  margin-right: 6px;
}
#chart[data-hover] .hover-readout {
  display: block;
}
#chart[data-cursor-side='right'] .hover-readout {
  left: calc(var(--cursor-x) + 8px);
}
#chart[data-cursor-side='left'] .hover-readout {
  left: calc(var(--cursor-x) - 8px);
  transform: translateX(-100%);
}
.note {
  color: var(--_warn);
}
#error {
  border: 1px solid var(--_bad);
  border-left-width: 5px;
  border-radius: 6px;
  background: var(--_bad-bg);
  padding: 10px 14px;
  margin: 0 0 12px;
  overflow-wrap: anywhere;
}
/* the chart */
svg.plot {
  display: block;
  user-select: none;
}
svg text {
  fill: var(--_fg);
  font-size: 11px;
  font-family: system-ui, sans-serif;
}
.tick {
  stroke: var(--_muted);
}
.tick-label,
.range-label,
.empty-label {
  fill: var(--_muted);
}
.range-label,
.tick-label,
.state-label,
.mark text {
  paint-order: stroke;
  stroke: var(--_panel);
  stroke-width: 3px;
  stroke-linejoin: round;
}
.unrecorded {
  fill: var(--_unrecorded);
}
.unrecorded-label {
  fill: var(--_muted);
  font-size: 10px;
  paint-order: stroke;
  stroke: var(--_panel);
  stroke-width: 3px;
  stroke-linejoin: round;
}
.dropped {
  fill: var(--_warn-fill);
  stroke: var(--_warn);
  stroke-dasharray: 3 3;
}
.cursor-line {
  display: none;
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(var(--lane-head-width) + var(--cursor-x));
  z-index: 2;
  width: 1px;
  background: var(--_cursor);
  pointer-events: none;
}
.cursor-line.pinned {
  width: 1.5px;
  background: var(--_sent);
}
.cursor-line.pinned::before {
  content: '';
  position: absolute;
  top: 0;
  left: -4px;
  width: 9px;
  height: 7px;
  background: var(--_sent);
  clip-path: polygon(0 0, 100% 0, 50% 100%);
}
#chart[data-cursor-side] > .cursor-line {
  display: block;
}
.hover-line {
  display: none;
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(var(--lane-head-width) + var(--hover-x));
  z-index: 2;
  width: 1px;
  border-left: 1px dashed var(--_muted);
  pointer-events: none;
}
#chart[data-pinned-hover] > .hover-line {
  display: block;
}
.ref-line {
  display: none;
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(var(--lane-head-width) + var(--ref-x));
  z-index: 2;
  width: 1px;
  border-left: 1.5px dashed var(--_base);
  pointer-events: none;
}
#chart[data-ref] > .ref-line {
  display: block;
}
.selection {
  fill: var(--_selection);
}
.fail-line {
  stroke: var(--_bad);
  stroke-width: 1.5;
  stroke-dasharray: 5 3;
  pointer-events: none;
}
.sim-tie {
  stroke: var(--_warn);
  stroke-width: 1.5;
  stroke-dasharray: 3 2;
  pointer-events: none;
}
.sim-cluster {
  cursor: pointer;
}
.sim-cluster rect {
  fill: var(--_warn-bg);
  stroke: var(--_warn);
  stroke-width: 1;
}
.sim-cluster text {
  fill: var(--_warn);
  font-size: 10px;
  font-weight: 700;
}
.sim-cluster:focus-visible,
.step:focus-visible {
  outline: 2px solid var(--_sent);
  outline-offset: 1px;
}
.step {
  cursor: pointer;
}
.step .bar {
  fill: var(--_neutral-fill);
  stroke: currentColor;
}
.step.st-passed .bar {
  fill: var(--_ok-fill);
}
.step.st-failed .bar {
  fill: var(--_bad-fill);
  stroke-width: 2;
}
.step.st-unfinished .bar {
  fill: var(--_warn-fill);
  stroke-dasharray: 4 2;
}
.step .marker {
  fill: currentColor;
}
.step .skipped {
  fill: none;
  stroke: currentColor;
  stroke-dasharray: 2 2;
}
.step .open {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
}
.step .decided {
  stroke: currentColor;
  stroke-width: 2;
}
.step .limit {
  stroke: currentColor;
  stroke-width: 1;
}
.step.st-unknown {
  color: var(--_fg);
}
.step-label {
  font-weight: 600;
}
.series {
  fill: none;
  stroke-width: 2;
  stroke-linejoin: round;
}
.series.sent {
  stroke: var(--_sent);
}
.series.seen {
  stroke: var(--_seen);
  stroke-width: 1.25;
}
.series.held {
  stroke: var(--_neutral);
  stroke-width: 4;
  opacity: 0.6;
}
.series.not-applied {
  stroke: var(--_bad);
  stroke-dasharray: 4 3;
  stroke-width: 1.5;
}
.series.not-known {
  stroke: var(--_warn);
  stroke-dasharray: 1 3;
  stroke-linecap: round;
  stroke-width: 2;
}
.series.base {
  stroke: var(--_base);
  stroke-width: 1;
  stroke-dasharray: 4 2;
}
.pt.sent {
  fill: var(--_sent);
}
.pt.seen {
  fill: var(--_seen);
}
.pt.not-applied {
  fill: var(--_panel);
  stroke: var(--_bad);
  stroke-width: 1.5;
}
.pt.not-known {
  fill: var(--_panel);
  stroke: var(--_warn);
  stroke-width: 1.5;
}
rect.state {
  stroke: var(--_panel);
  stroke-width: 0.5;
}
rect.state.v-true {
  fill: var(--_true);
  opacity: 0.75;
}
rect.state.v-false {
  fill: var(--_grid);
}
rect.state.v-null,
rect.state.v-mixed {
  fill: var(--_neutral-fill);
}
rect.state.v-e0 {
  fill: var(--_e0);
}
rect.state.v-e1 {
  fill: var(--_e1);
}
rect.state.v-e2 {
  fill: var(--_e2);
}
rect.state.not-applied {
  fill: var(--_bad-fill);
  stroke: var(--_bad);
  stroke-width: 1.5;
  stroke-dasharray: 4 3;
}
rect.state.not-known {
  fill: var(--_warn-fill);
  stroke: var(--_warn);
  stroke-width: 1.5;
  stroke-dasharray: 1.5 2.5;
}
rect.state.held {
  fill: var(--_neutral);
  opacity: 0.6;
  stroke: none;
}
.state-edge-tick {
  stroke: var(--_true);
  stroke-width: 2.5;
}
.state-edge-label {
  fill: var(--_fg);
  font-size: 10px;
  font-weight: 700;
  paint-order: stroke;
  stroke: var(--_panel);
  stroke-width: 3px;
  stroke-linejoin: round;
  pointer-events: none;
}
.state-label {
  pointer-events: none;
}
.band .allowed {
  fill: var(--_neutral-fill);
}
.band.ok .allowed {
  fill: var(--_ok-fill);
}
.band.bad .allowed {
  fill: var(--_bad-fill);
}
.band .threshold {
  stroke: var(--_neutral);
  stroke-dasharray: 5 3;
}
.band.ok .threshold {
  stroke: var(--_ok);
}
.band.bad .threshold {
  stroke: var(--_bad);
}
.band .threshold.limit {
  stroke-width: 0.75;
  stroke-dasharray: 2 3;
}
.band .expect-box {
  fill: none;
  stroke: var(--_neutral);
  stroke-width: 1.5;
}
.band .expect-box.dynamic {
  fill: var(--_neutral-fill);
}
.band.ok .expect-box {
  stroke: var(--_ok);
}
.band.ok .expect-box.dynamic {
  fill: var(--_ok-fill);
}
.band.bad .expect-box {
  stroke: var(--_bad);
  stroke-width: 2;
}
.band.bad .expect-box.dynamic {
  fill: var(--_bad-fill);
}
.expect-label {
  font-size: 10px;
}
.mark circle {
  fill: var(--_bad);
  stroke: var(--_panel);
  stroke-width: 1.5;
}
.mark.compared path {
  fill: var(--_panel);
  stroke: var(--_bad);
  stroke-width: 2;
}
.mark text {
  font-weight: 700;
  pointer-events: none;
}
.mark.bad text {
  fill: var(--_bad);
}
.mark.ok text {
  fill: var(--_ok);
}
.mark.warn text {
  fill: var(--_warn);
}
.mark.write rect {
  fill: var(--_panel);
  stroke-width: 1.5;
}
.mark.write.ok rect {
  stroke: var(--_ok);
}
.mark.write.bad rect {
  stroke: var(--_bad);
}
.mark.write.warn rect {
  stroke: var(--_warn);
}
.mark.write.cause rect {
  stroke-width: 3;
}
.mark .glyph {
  font-size: 10px;
}
.line-mark rect,
.line-mark path {
  fill: var(--_neutral-fill);
  stroke: var(--_neutral);
}
.line-mark.line-set path {
  fill: var(--_sent);
  stroke: none;
}
.line-mark.line-dither rect {
  fill: none;
  stroke: var(--_base);
  stroke-dasharray: 2 2;
}
.line-mark.line-dither path {
  fill: none;
  stroke: var(--_base);
}
.line-mark.line-unknown line {
  stroke: var(--_fg);
}
.line-mark text {
  font-size: 9px;
  fill: var(--_muted);
}
/* the step chosen on the chart or in the table (the property step) */
.step.selected .bar,
.step.selected .marker,
.step.selected .skipped {
  stroke-width: 3;
}
.step.selected .step-label {
  font-weight: 700;
}
tr.selected td {
  background: var(--_selection);
}
.var-label {
  font-weight: 600;
  margin-right: 6px;
}
/* virtual-time ECU events strip and synchronized correlation drawer */
.lane.ecu-events {
  border-top: 1px solid var(--_border);
  border-bottom: none;
}
.lane.ecu-events .lane-head > div {
  min-width: 0;
  max-width: 100%;
}
.lane.ecu-events .readout {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ev-tick {
  cursor: pointer;
}
.ev-tick line {
  stroke-width: 2;
}
.ev-tick.ev-info {
  color: var(--_sent);
}
.ev-tick.ev-warning {
  color: var(--_warn);
}
.ev-tick.ev-error {
  color: var(--_bad);
}
.ev-tick line {
  stroke: currentColor;
}
.ev-tick .ev-dot {
  fill: currentColor;
  stroke: var(--_panel);
  stroke-width: 1;
}
.ev-tick .ev-badge-bg {
  fill: var(--_panel);
  stroke: currentColor;
  stroke-width: 1;
}
.ev-tick .ev-badge-txt {
  fill: currentColor;
  font-size: 9.5px;
  font-weight: 700;
}
.ev-tick:focus-visible {
  outline: 2px solid var(--_sent);
  outline-offset: 1px;
}
#ecu-events {
  margin-top: 10px;
}
.ecu-events-panel {
  margin: 0;
  border: 1px solid var(--_border);
  border-radius: 6px;
  background: var(--_panel);
  padding: 6px 10px;
}
.ecu-events-panel > summary {
  padding: 2px 0;
}
.ecu-events-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin: 8px 0 6px;
}
.ecu-events-controls select,
.ecu-events-controls input[type='search'] {
  font: inherit;
  color: var(--_fg);
  background: var(--_bg);
  border: 1px solid var(--_border);
  border-radius: 4px;
  padding: 2px 6px;
}
.ecu-events-controls input[type='search'] {
  min-width: 140px;
  flex: 1 1 160px;
  max-width: 260px;
}
.ecu-events-visible-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
}
.ecu-events-wrap {
  max-height: 240px;
  overflow: auto;
  border-top: 1px solid var(--_grid);
}
.ecu-events-table thead th {
  position: sticky;
  top: 0;
  background: var(--_panel);
  z-index: 1;
}
tr.ecu-event-row {
  cursor: pointer;
}
tr.ecu-event-row:hover td {
  background: var(--_bg);
}
tr.ecu-event-row.selected td,
tr.ecu-event-row.active-at-cursor td {
  background: var(--_selection);
}
tr.ecu-event-row:focus-visible {
  outline: 2px solid var(--_sent);
  outline-offset: -2px;
}
.ev-level {
  display: inline-block;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid currentColor;
  white-space: nowrap;
}
.ev-level.ev-info {
  color: var(--_sent);
}
.ev-level.ev-warning {
  color: var(--_warn);
}
.ev-level.ev-error {
  color: var(--_bad);
}
.ecu-events-more {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}

/* virtual-time CAN frames synchronized correlation drawer */
#can-frames {
  margin-top: 10px;
}
.can-frames-panel {
  margin: 0;
  border: 1px solid var(--_border);
  border-radius: 6px;
  background: var(--_panel);
  padding: 6px 10px;
}
.can-frames-panel > summary {
  padding: 2px 0;
}
.can-frames-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin: 8px 0 6px;
}
.can-frames-controls select,
.can-frames-controls input[type='search'] {
  font: inherit;
  color: var(--_fg);
  background: var(--_bg);
  border: 1px solid var(--_border);
  border-radius: 4px;
  padding: 2px 6px;
}
.can-frames-controls input[type='search'] {
  min-width: 160px;
  flex: 1 1 200px;
  max-width: 320px;
}
.can-frames-visible-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
}
.can-frames-wrap {
  max-height: 280px;
  overflow: auto;
  border-top: 1px solid var(--_grid);
}
.can-frames-table thead th {
  position: sticky;
  top: 0;
  background: var(--_panel);
  z-index: 1;
}
tr.can-frame-row {
  cursor: pointer;
}
tr.can-frame-row:hover td {
  background: var(--_bg);
}
tr.can-frame-row.nearest-to-cursor td {
  background: color-mix(in srgb, var(--_selection) 55%, transparent);
}
tr.can-frame-row.selected td,
tr.can-frame-row.active-at-cursor td {
  background: var(--_selection);
}
tr.can-frame-row:focus-visible {
  outline: 2px solid var(--_sent);
  outline-offset: -2px;
}
.can-id-cell {
  white-space: nowrap;
}
.can-flag {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 600;
  border: 1px solid var(--_border);
  color: var(--_muted);
}
.can-j1939 {
  margin-left: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
}
.can-data-cell code {
  white-space: pre;
}
.can-frames-more {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
`;

  // src/element.ts
  var OPTIONS = {
    src: ["src", "string", "source"],
    "file-name": ["fileName", "string", "name"],
    cursor: ["cursor", "number", "cursor"],
    step: ["step", "number", "step"],
    from: ["from", "number", "from"],
    to: ["to", "number", "to"],
    variables: ["variables", "list", "chart"],
    hide: ["hide", "string", "none"],
    compact: ["compact", "boolean", "chart"],
    theme: ["theme", "string", "none"]
  };
  var PARTS = [
    "header",
    "summary",
    "toolbar",
    "help",
    "steps",
    "events",
    "can",
    "readout",
    "legend",
    "tables"
  ];
  var THEMES = ["light", "dark", "auto"];
  var PROPERTIES = {
    data: "source",
    token: "source",
    headers: "source",
    labels: "chart",
    messages: "language"
  };
  function skeleton() {
    return [
      h(
        "header",
        { id: "head" },
        h(
          "div",
          {},
          h("h2", { id: "title", "data-text": "page.title" }),
          h("div", { id: "facts", class: "small" })
        ),
        h("slot", { name: "actions" })
      ),
      h("div", { id: "error", role: "alert", hidden: true }),
      h(
        "section",
        { id: "view", hidden: true },
        h("div", { id: "summary" }),
        h(
          "div",
          { id: "toolbar", class: "toolbar small" },
          h("span", { id: "range", class: "muted" }),
          h("button", { id: "show-failure", type: "button", "data-text": "page.showFailure" }),
          h("button", { id: "show-all", type: "button", "data-text": "page.whole" }),
          h("button", { id: "zoom-out", type: "button", "data-text": "page.zoomOut" }),
          h("button", {
            id: "pan-left",
            type: "button",
            "data-label": "page.panLeft",
            text: "◀"
          }),
          h("button", {
            id: "pan-right",
            type: "button",
            "data-label": "page.panRight",
            text: "▶"
          }),
          h("button", {
            id: "unpin-cursor",
            type: "button",
            "data-text": "page.unpinCursor",
            hidden: true
          }),
          h("button", {
            id: "clear-ref",
            type: "button",
            "data-text": "page.clearRef",
            hidden: true
          }),
          h("span", { id: "participants", class: "toolbar" })
        ),
        h("p", { id: "help", class: "muted small", "data-text": "page.help" }),
        h("div", { id: "hidden-vars", hidden: true }),
        h("p", { id: "chart-note", class: "note small", role: "status", hidden: true }),
        h("div", { id: "chart", tabindex: "0", "data-label": "page.chartLabel" }),
        h("section", {
          id: "step-details",
          class: "small",
          "data-label": "step.details",
          tabindex: "0",
          hidden: true
        }),
        h("p", { id: "chart-hint", "data-text": "page.hint" }),
        h("section", { id: "ecu-events", hidden: true }),
        h("section", { id: "can-frames", hidden: true }),
        h("div", { id: "tables" })
      )
    ];
  }
  function translate(c) {
    for (const el of c.root.querySelectorAll("[data-text]")) {
      const key = el.dataset["text"];
      if (key) fill(el, c.tRaw(key));
    }
    for (const el of c.root.querySelectorAll("[data-label]")) {
      const key = el.dataset["label"];
      if (key) el.setAttribute("aria-label", c.t(key));
    }
    if (!c.state.model) {
      const titleEl = c.$("title");
      if (titleEl) titleEl.textContent = c.t("page.title");
    }
  }
  var cachedCss = null;
  var sheet = null;
  function adoptStyles(shadow) {
    const globalCss = globalThis.VehicleSilTimelineStyles;
    const css = typeof globalCss === "string" ? globalCss : TIMELINE_STYLES;
    if (typeof css !== "string") return;
    if ("adoptedStyleSheets" in shadow && typeof CSSStyleSheet === "function") {
      if (!sheet || cachedCss !== css) {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        cachedCss = css;
      }
      shadow.adoptedStyleSheets = [sheet];
    } else {
      shadow.append(h("style", { text: css }));
    }
  }
  function warn(c, key, args) {
    const said = `${key} ${JSON.stringify(args)}`;
    if (c.warned.has(said)) return;
    c.warned.add(said);
    console.warn(text(c.language, key, args, c.options.messages));
  }
  function check(c, property, value) {
    if (["cursor", "step", "from", "to"].includes(property)) {
      if (value !== null && value !== void 0 && value !== "" && parseNumber(value) === null)
        warn(c, "warn.number", { name: property, value: String(value) });
      const { from, to } = c.options;
      if ((property === "from" || property === "to") && isNum(from) && isNum(to) && from >= to)
        warn(c, "warn.range", { from, to });
    } else if (property === "hide") {
      for (const word of parseList(value) ?? [])
        if (!PARTS.includes(word))
          warn(c, "warn.hide", { value: word, known: PARTS.join(", ") });
    } else if (property === "theme") {
      if (value !== null && value !== void 0 && !THEMES.includes(String(value)))
        warn(c, "warn.theme", { value: String(value) });
    }
  }
  function createTimelineElementClass(Base = globalThis.HTMLElement) {
    class VehicleSilTimelineElement extends Base {
      static get observedAttributes() {
        return [...Object.keys(OPTIONS), "lang"];
      }
      /** Per-instance state for this element; not part of the public API. */
      #c;
      constructor() {
        super();
        const root = this.attachShadow({ mode: "open" });
        const c = createContext(this, root);
        this.#c = c;
        adoptStyles(c.root);
        c.root.append(...skeleton());
        attachControls(c);
      }
      connectedCallback() {
        const self = this;
        for (const name of [...Object.values(OPTIONS).map(([p]) => p), ...Object.keys(PROPERTIES)]) {
          if (Object.prototype.hasOwnProperty.call(this, name)) {
            const value = self[name];
            delete self[name];
            self[name] = value;
          }
        }
        this.#schedule();
      }
      disconnectedCallback() {
        const c = this.#c;
        if (c.abort) {
          stopLoad(c);
          c.changes.add("source");
        }
      }
      attributeChangedCallback(name, before, after) {
        if (name === "lang") {
          this.#change("language");
          return;
        }
        const spec = OPTIONS[name];
        if (!spec) return;
        const [property, kind, what] = spec;
        const c = this.#c;
        const o = c.options;
        if (name === "hide" && after !== null && after.includes(",")) {
          this.setAttribute("hide", (parseList(after) ?? []).join(" "));
          return;
        }
        if (kind === "number") o[property] = parseNumber(after);
        else if (kind === "list") o[property] = parseList(after);
        else if (kind === "boolean") o[property] = after !== null;
        check(c, property, after);
        this.#change(what, before !== after || what === "source" || kind === "number");
      }
      /** Redraws what a change needs, once for all the changes made at the same time. */
      #change(what, really = true) {
        if (!really || what === "none") return;
        this.#c.changes.add(what);
        this.#schedule();
      }
      /** Draws the changes made so far, once, after the code that made them. */
      #schedule() {
        const c = this.#c;
        if (c.scheduled || !this.isConnected) return;
        c.scheduled = true;
        queueMicrotask(() => this.#flush());
      }
      #flush() {
        const c = this.#c;
        c.scheduled = false;
        if (!this.isConnected) return;
        const what = c.changes;
        c.changes = /* @__PURE__ */ new Set();
        const o = c.options;
        const known = [...LANGUAGES, ...Object.keys(isObject(o.messages) ? o.messages : {})];
        const navigatorLanguages = navigator.languages ?? [navigator.language];
        c.language = chooseLanguage([this.getAttribute("lang"), ...navigatorLanguages], known);
        c.quiet = true;
        try {
          if (what.has("language")) translate(c);
          if (what.has("source")) {
            if (o.data !== null && o.data !== void 0) {
              stopLoad(c);
              c.input = o.data;
              c.inputName = this.fileName || null;
              load(c, o.data, c.inputName);
            } else if (this.src) {
              fromSrc(c, this.src);
            } else {
              clear(c);
            }
          } else if (what.has("language") && c.input !== null) {
            load(c, c.input, c.inputName, true);
          } else if (what.has("language") && c.error) {
            showError(c, c.error.say, c.error.status, false, true);
          } else if (what.has("chart") && c.state.model) {
            renderChart(c);
          }
          if (what.has("name") && !what.has("source") && c.state.model) {
            c.inputName = this.fileName || (o.data === null ? c.srcName : null);
            c.state.file = c.inputName;
            renderHeader(c, c.state.model);
          }
          if (!c.state.model) return;
          if (what.has("step")) showStep(c, stepOf(c, o.step) ?? null);
          if ((what.has("from") || what.has("to")) && c.state.view) {
            const from = what.has("from") && o.from !== null ? o.from : c.state.view[0];
            const to = what.has("to") && o.to !== null ? o.to : c.state.view[1];
            setView(c, [from, to]);
          }
          if (what.has("cursor")) {
            c.state.cursor = o.cursor;
            c.state.selectedEventIndex = null;
            c.state.selectedCanIndex = null;
            c.state.pinned = false;
            c.state.pinnedCursor = null;
            updateCursor(c);
          }
        } finally {
          c.quiet = false;
        }
      }
      /** Loads src again (the file may have changed, or the token). */
      reload() {
        this.#change("source");
      }
      /** Runs an imperative navigation method with events enabled regardless of whether called from a data or src load listener. */
      #runImperative(fn) {
        const c = this.#c;
        if (!c.state.model) return false;
        const prevQuiet = c.quiet;
        c.quiet = false;
        try {
          return fn(c);
        } finally {
          c.quiet = prevQuiet;
        }
      }
      /** Jumps to the failure timestamp, pinning the cursor and selecting the failed step. */
      jumpToFailure(options) {
        return this.#runImperative((c) => {
          if ((c.changes.has("from") || c.changes.has("to")) && c.state.view) {
            const from = c.changes.has("from") && c.options.from !== null ? c.options.from : c.state.view[0];
            const to = c.changes.has("to") && c.options.to !== null ? c.options.to : c.state.view[1];
            c.changes.delete("from");
            c.changes.delete("to");
            setView(c, [from, to], true);
          }
          return jumpToFailureImpl(c, options);
        });
      }
      /** Focuses a step by its 1-based index, pinning the cursor to its timestamp. */
      focusStep(index, options) {
        return this.#runImperative((c) => {
          if ((c.changes.has("from") || c.changes.has("to")) && c.state.view) {
            const from = c.changes.has("from") && c.options.from !== null ? c.options.from : c.state.view[0];
            const to = c.changes.has("to") && c.options.to !== null ? c.options.to : c.state.view[1];
            c.changes.delete("from");
            c.changes.delete("to");
            setView(c, [from, to], true);
          }
          return focusStepImpl(c, parseNumber(index), options);
        });
      }
      /** Resets the horizontal view to the whole run without modifying sticky from/to options. */
      resetView() {
        this.#runImperative((c) => {
          if (c.state.model) setView(c, c.state.model.domain);
          return true;
        });
      }
      /** Pans the current horizontal view by fraction of the current span, clamped to the run domain. */
      pan(fraction) {
        const f = parseNumber(fraction);
        if (f === null) return;
        this.#runImperative((c) => {
          if (!c.state.model || !c.state.view) return false;
          const span = c.state.view[1] - c.state.view[0];
          setView(c, panView(c.state.model.domain, c.state.view, span * f));
          return true;
        });
      }
      /** Widens the current horizontal view around its midpoint, clamped to the run domain. */
      zoomOut() {
        this.#runImperative((c) => {
          if (!c.state.view) return false;
          const [t0, t1] = c.state.view;
          const half = t1 - t0;
          setView(c, [t0 - half / 2, t1 + half / 2]);
          return true;
        });
      }
      /** Clears a pinned cursor and any Δt reference marker without changing zoom or step selection. */
      unpinCursor() {
        this.#runImperative((c) => {
          c.state.pinned = false;
          c.state.pinnedCursor = null;
          c.state.refCursor = null;
          c.state.selectedEventIndex = null;
          c.state.selectedCanIndex = null;
          updateCursor(c);
          return true;
        });
      }
      /** Clamps and pins the cursor at `atMs` (scrolling into view if outside the zoom window) and emits `cursorchange`. */
      pinCursor(atMs) {
        const at = parseNumber(atMs);
        if (at === null) return false;
        return this.#runImperative((c) => {
          let flushedView = false;
          if ((c.changes.has("from") || c.changes.has("to")) && c.state.view) {
            const prev0 = c.state.view[0];
            const prev1 = c.state.view[1];
            const from = c.changes.has("from") && c.options.from !== null ? c.options.from : c.state.view[0];
            const to = c.changes.has("to") && c.options.to !== null ? c.options.to : c.state.view[1];
            c.changes.delete("from");
            c.changes.delete("to");
            setView(c, [from, to], true);
            flushedView = c.state.view[0] !== prev0 || c.state.view[1] !== prev1;
          }
          c.changes.delete("cursor");
          return pinCursorImpl(c, at, flushedView ? { flushedView: true } : void 0);
        });
      }
      // --- the simple options
      get src() {
        return this.getAttribute("src") ?? "";
      }
      set src(v) {
        this.#setOrRemove("src", v === null || v === void 0 || v === "" ? null : String(v));
      }
      get fileName() {
        return this.getAttribute("file-name") ?? "";
      }
      set fileName(v) {
        this.#setOrRemove("file-name", v === null || v === void 0 || v === "" ? null : String(v));
      }
      get hide() {
        return this.getAttribute("hide") ?? "";
      }
      set hide(v) {
        const words = parseList(v);
        this.#setOrRemove("hide", words ? words.join(" ") : null);
      }
      get theme() {
        return this.getAttribute("theme") ?? "auto";
      }
      set theme(v) {
        this.#setOrRemove(
          "theme",
          v === null || v === void 0 || v === "" ? null : String(v)
        );
      }
      get compact() {
        return this.hasAttribute("compact");
      }
      set compact(v) {
        this.toggleAttribute("compact", Boolean(v));
      }
      get variables() {
        return this.#c.options.variables ? [...this.#c.options.variables] : null;
      }
      set variables(v) {
        this.#c.options.variables = parseVarList(v);
        this.#change("chart");
      }
      get cursor() {
        return this.#c.changes.has("cursor") || !this.#c.state.model ? this.#c.options.cursor : this.#c.state.cursor;
      }
      set cursor(v) {
        check(this.#c, "cursor", v);
        this.#c.options.cursor = parseNumber(v);
        this.#change("cursor");
      }
      get step() {
        return this.#c.changes.has("step") || !this.#c.state.model ? this.#c.options.step : this.#c.state.step;
      }
      set step(v) {
        check(this.#c, "step", v);
        this.#c.options.step = parseNumber(v);
        this.#change("step");
      }
      get from() {
        return this.#c.changes.has("from") || !this.#c.state.view ? this.#c.options.from : this.#c.state.view[0];
      }
      set from(v) {
        this.#c.options.from = parseNumber(v);
        check(this.#c, "from", v);
        this.#change("from");
      }
      get to() {
        return this.#c.changes.has("to") || !this.#c.state.view ? this.#c.options.to : this.#c.state.view[1];
      }
      set to(v) {
        this.#c.options.to = parseNumber(v);
        check(this.#c, "to", v);
        this.#change("to");
      }
      // --- the options that are properties only
      get data() {
        return this.#c.options.data;
      }
      set data(v) {
        this.#c.options.data = v === void 0 ? null : v;
        this.#change("source");
      }
      get token() {
        return this.#c.options.token;
      }
      set token(v) {
        this.#c.options.token = typeof v === "string" && v !== "" ? v : null;
        this.#change("source", !this.#c.options.data);
      }
      get headers() {
        return this.#c.options.headers;
      }
      set headers(v) {
        this.#c.options.headers = isObject(v) ? v : null;
        this.#change("source", !this.#c.options.data);
      }
      get labels() {
        return this.#c.options.labels;
      }
      set labels(v) {
        this.#c.options.labels = isObject(v) ? v : null;
        this.#change("chart");
      }
      get messages() {
        return this.#c.options.messages;
      }
      set messages(v) {
        this.#c.options.messages = isObject(v) ? v : null;
        this.#change("language");
      }
      #setOrRemove(name, value) {
        if (value === null) this.removeAttribute(name);
        else this.setAttribute(name, value);
      }
    }
    return VehicleSilTimelineElement;
  }

  // src/index.ts
  var api = {
    FORMAT,
    KNOWN,
    MESSAGES,
    LANGUAGES,
    pickLanguage,
    chooseLanguage,
    setLanguage,
    t,
    text,
    statusWord,
    readTimeline,
    buildModel,
    makeScale,
    initialView,
    panView,
    stepViewFor,
    failureJumpView,
    stepFocusView,
    estimateTextWidth,
    truncateLabel,
    sameStartGroups,
    layoutStepItems,
    variableChangedNear,
    modelMetadata,
    niceTicks,
    packRows,
    pointState,
    holdSegments,
    stateBandLayout,
    decimate,
    valueAt,
    readoutText,
    writeWords,
    laneRange,
    defaultFit,
    mergeEqual,
    laneKind,
    fmtValue,
    fmtMs,
    compareText,
    stepFile,
    lineFile,
    stepTitle,
    lineTitle,
    callStackFrames,
    groupEventsByTime,
    filterEcuEvents,
    decodeJ1939Id,
    formatCanIdHex,
    formatCanDataHex,
    filterCanFrames
  };
  var globalScope = globalThis;
  globalScope["VehicleSilTimelineMessages"] = MESSAGES;
  globalScope["VehicleSilTimelineStyles"] = TIMELINE_STYLES;
  globalScope["VehicleSilTimeline"] = api;
  if (typeof document !== "undefined" && typeof customElements !== "undefined") {
    const VehicleSilTimelineElement = createTimelineElementClass();
    api.Element = VehicleSilTimelineElement;
    if (!customElements.get("vehicle-sil-timeline")) {
      customElements.define(
        "vehicle-sil-timeline",
        VehicleSilTimelineElement
      );
    }
  }
})();
