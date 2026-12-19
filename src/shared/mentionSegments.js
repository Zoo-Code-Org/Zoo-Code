import { mentionSegmentSchema } from "@roo-code/types";
const segmentsSchema = mentionSegmentSchema.array();
export const joinSegments = (segments) => segments.map((s) => s.text).join("");
/** The text that may have mentions expanded, one user part per line. */
export const userText = (segments) => segments
    .filter((s) => s.source === "user")
    .map((s) => s.text)
    .join("\n");
export const userSegments = (text) => (text ? [{ text, source: "user" }] : []);
export const generatedSegments = (text) => (text ? [{ text, source: "generated" }] : []);
/** Drops empty parts and joins neighbors that have the same source. */
const merge = (segments) => {
    const result = [];
    for (const segment of segments) {
        if (!segment.text)
            continue;
        const last = result[result.length - 1];
        if (last?.source === segment.source) {
            last.text += segment.text;
        }
        else {
            result.push({ ...segment });
        }
    }
    return result;
};
/**
 * Checks segments that arrive from outside. Fails closed: anything that is
 * not a valid list whose text matches `text` becomes all generated.
 */
export const normalizeSegments = (text, segments) => {
    const parsed = segmentsSchema.safeParse(segments);
    return parsed.success && joinSegments(parsed.data) === text ? merge(parsed.data) : generatedSegments(text);
};
export const trimSegments = (segments) => {
    const result = merge(segments);
    while (result.length > 0) {
        const first = result[0];
        first.text = first.text.trimStart();
        if (first.text)
            break;
        result.shift();
    }
    while (result.length > 0) {
        const last = result[result.length - 1];
        last.text = last.text.trimEnd();
        if (last.text)
            break;
        result.pop();
    }
    return result;
};
const slice = (segments, start, end) => {
    const result = [];
    let offset = 0;
    for (const segment of segments) {
        const from = Math.max(start - offset, 0);
        const to = Math.min(end - offset, segment.text.length);
        if (from < to)
            result.push({ text: segment.text.slice(from, to), source: segment.source });
        offset += segment.text.length;
    }
    return result;
};
const sourcesOf = (segments) => segments.flatMap((s) => Array.from({ length: s.text.length }, () => s.source));
/**
 * Records a manual edit. The changed range is the part between the common
 * prefix and the common suffix. The new text there is `user`. The rest keeps
 * its source. An equal letter next to the edit makes the range ambiguous, so
 * the diff runs from both ends and a letter stays `user` only if both agree.
 * If the segments do not match `oldValue`, the result is all generated.
 */
export const applyEdit = (segments, oldValue, newValue) => {
    if (joinSegments(segments) !== oldValue)
        return generatedSegments(newValue);
    const max = Math.min(oldValue.length, newValue.length);
    const prefixOf = (limit) => {
        let n = 0;
        while (n < limit && oldValue[n] === newValue[n])
            n++;
        return n;
    };
    const suffixOf = (limit) => {
        let n = 0;
        while (n < limit && oldValue[oldValue.length - 1 - n] === newValue[newValue.length - 1 - n])
            n++;
        return n;
    };
    const retag = (prefix, suffix) => sourcesOf([
        ...slice(segments, 0, prefix),
        ...userSegments(newValue.slice(prefix, newValue.length - suffix)),
        ...slice(segments, oldValue.length - suffix, oldValue.length),
    ]);
    const prefixFirst = prefixOf(max);
    const a = retag(prefixFirst, suffixOf(max - prefixFirst));
    const suffixFirst = suffixOf(max);
    const b = retag(prefixOf(max - suffixFirst), suffixFirst);
    return merge(Array.from({ length: newValue.length }, (_, i) => ({
        text: newValue[i],
        source: a[i] === "user" && b[i] === "user" ? "user" : "generated",
    })));
};
//# sourceMappingURL=mentionSegments.js.map