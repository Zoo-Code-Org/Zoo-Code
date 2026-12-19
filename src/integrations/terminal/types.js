export class ShellIntegrationError extends Error {
    commandSubmitted;
    constructor(message, commandSubmitted) {
        super(message);
        this.commandSubmitted = commandSubmitted;
    }
}
//# sourceMappingURL=types.js.map