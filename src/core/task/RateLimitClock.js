export class RateLimitClock {
    lastRequestTime;
    getLastRequestTime() {
        return this.lastRequestTime;
    }
    recordRequest() {
        this.lastRequestTime = performance.now();
    }
}
export function createRateLimitClock() {
    return new RateLimitClock();
}
//# sourceMappingURL=RateLimitClock.js.map