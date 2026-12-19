export class DiagnosticsRecorder {
    capacity;
    events = [];
    totalEventCount = 0;
    constructor(capacity = 200) {
        this.capacity = capacity;
    }
    record(event) {
        this.totalEventCount++;
        this.events.push({ ...event, timestamp: event.timestamp ?? new Date().toISOString() });
        if (this.events.length > this.capacity) {
            this.events.splice(0, this.events.length - this.capacity);
        }
    }
    snapshot(limit = 100) {
        const boundedLimit = Math.max(0, Math.min(limit, this.capacity));
        return {
            events: this.events.slice(-boundedLimit),
            truncated: this.totalEventCount > boundedLimit,
        };
    }
}
//# sourceMappingURL=recorder.js.map