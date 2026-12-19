let isTtsEnabled = false;
export const setTtsEnabled = (enabled) => (isTtsEnabled = enabled);
let speed = 1.0;
export const setTtsSpeed = (newSpeed) => (speed = newSpeed);
let sayInstance = undefined;
let queue = [];
export const playTts = async (message, options = {}) => {
    if (!isTtsEnabled) {
        return;
    }
    try {
        queue.push({ message, options });
        await processQueue();
    }
    catch {
        // TTS is optional. Ignore playback errors.
    }
};
export const stopTts = () => {
    sayInstance?.stop();
    sayInstance = undefined;
    queue = [];
};
const processQueue = async () => {
    if (!isTtsEnabled || sayInstance) {
        return;
    }
    const item = queue.shift();
    if (!item) {
        return;
    }
    try {
        const { message: nextUtterance, options } = item;
        await new Promise((resolve, reject) => {
            const say = require("say");
            sayInstance = say;
            options.onStart?.();
            // say's Linux backend inserts this text into a Festival Scheme string literal.
            const speechText = process.platform === "linux" ? nextUtterance.replace(/["\\]/g, "\\$&") : nextUtterance;
            say.speak(speechText, undefined, speed, (err) => {
                options.onStop?.();
                if (err) {
                    reject(new Error(err));
                }
                else {
                    resolve();
                }
                sayInstance = undefined;
            });
        });
        await processQueue();
    }
    catch {
        sayInstance = undefined;
        await processQueue();
    }
};
//# sourceMappingURL=tts.js.map