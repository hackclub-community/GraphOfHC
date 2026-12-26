import * as fs from "fs";
import type { YswsEntry } from "./types";

export type YSWSEntry = YswsEntry;

function coerceHours(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === "string") {
        const match = /-?\d+(?:\.\d+)?/.exec(value);
        if (match) {
            const parsed = Number(match[0]);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return 0;
}

export function loadEntries(entriesPath: string): YswsEntry[] {
    const entriesData = fs.readFileSync(entriesPath, "utf-8");
    const rawEntries = JSON.parse(entriesData) as YswsEntry[];
    // Some upstream records contain dirty "hours" strings (e.g. "28null").
    // Coerce them to finite numbers so the payload conforms to YswsEntry.
    return rawEntries.map(entry => {
        const hours = coerceHours(entry.hours);
        return hours === entry.hours ? entry : { ...entry, hours };
    });
}

export { coerceHours };

export function indexEntriesById(entries: readonly YswsEntry[]): Map<string, YswsEntry> {
    const byId = new Map<string, YswsEntry>();
    for (const entry of entries) {
        if (byId.has(entry.id)) {
            throw new Error(`Duplicate project metadata id "${entry.id}".`);
        }
        byId.set(entry.id, entry);
    }
    return byId;
}

function getEntryFromIdInternal(entries: YswsEntry[], id: string): YswsEntry | undefined {
    return entries.find(entry => entry.id === id);
}

export function getEntryFromId(file: string, id: string): YswsEntry | undefined {
    const entries = loadEntries(file);
    return getEntryFromIdInternal(entries, id);
}
