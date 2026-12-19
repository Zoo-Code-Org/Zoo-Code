/** Freeze the snapshot and its flat options objects before publishing it. */
export function freezeCodeIndexConfigSnapshot(snapshot) {
    for (const value of Object.values(snapshot)) {
        if (value !== null && typeof value === "object") {
            Object.freeze(value);
        }
    }
    return Object.freeze(snapshot);
}
//# sourceMappingURL=config.js.map