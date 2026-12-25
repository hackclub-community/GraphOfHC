declare const require: (moduleName: "fs") => {
    readFileSync(path: string, encoding: "utf-8"): string;
};
const fs = require("fs");
interface YSWSEntry {
    id: string;
    ysws: string;
    code_url: string;
    description: string;
    demo_url: string;
    hours: number;
    name: string;
}
function loadEntries(entriesPath: string): YSWSEntry[] {
    const entriesData = fs.readFileSync(entriesPath, "utf-8");
    return JSON.parse(entriesData) as YSWSEntry[];
}
function getEntryFromIdInternal(entries: YSWSEntry[], id: string): YSWSEntry | undefined {
    return entries.find(entry => entry.id === id);
}
export function getEntryFromId(file: string, id: string): YSWSEntry | undefined {
    const entries = loadEntries(file);
    return getEntryFromIdInternal(entries, id);
}