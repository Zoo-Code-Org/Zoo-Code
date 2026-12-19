let traceSink;
/**
 * Installs the sink used for every subsequent trace event. Pass undefined to
 * restore the default console sink.
 */
export function setPersistenceTraceSink(sink) {
    traceSink = sink;
}
export function tracePersistenceEvent(stage, fields = {}) {
    const line = `[persistence-trace] ${JSON.stringify({
        ts: new Date().toISOString(),
        pid: process.pid,
        stage,
        ...fields,
    })}`;
    try {
        if (traceSink) {
            traceSink(line);
        }
        else {
            console.log(line);
        }
    }
    catch {
        // A failing sink must never break the write, read, or shutdown path.
    }
}
//# sourceMappingURL=persistenceTrace.js.map