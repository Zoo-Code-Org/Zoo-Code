export function markToolRejected(task, toolCallId) {
    task.didRejectTool = true;
    const context = task.activeToolContexts.get(toolCallId);
    if (context)
        context.didReject = true;
}
//# sourceMappingURL=toolExecutionContext.js.map