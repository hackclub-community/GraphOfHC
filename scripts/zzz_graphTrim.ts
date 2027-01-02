declare const require: (moduleName: "fs") => {
    readFileSync(path: string, encoding: "utf-8"): string;
    writeFileSync(path: string, data: string, encoding: "utf-8"): void;
};
import * as process from "process";
const fs = require("fs");


type GraphJSON = Record<string, {
    id: string;
    weight: number;
}[]>;

function loadGraph(graphPath: string): GraphJSON {
    const graphData = fs.readFileSync(graphPath, "utf-8");
    return JSON.parse(graphData) as GraphJSON;
}

function trimGraph(graphData: GraphJSON, top: number): GraphJSON {
    const trimmedGraph: GraphJSON = {};
    for (const [nodeId, edges] of Object.entries(graphData)) {
        const sortedEdges = edges.sort((a, b) => b.weight - a.weight);
        trimmedGraph[nodeId] = sortedEdges.slice(0, top);
    }
    return trimmedGraph;
}
const args: string[] = process.argv.slice(2);
const top = parseInt(args[0], 10);
if (isNaN(top) || top <= 0) {
    console.error("Please provide a valid positive integer for the number of top edges to keep.");
    process.exit(1);
}
const graphPath = "../generated/graph.json";
const graphData = loadGraph(graphPath);
const trimmedGraphData = trimGraph(graphData, top);
const outputPath = `../generated/trimmed_graph_top_${top}.json`;
fs.writeFileSync(outputPath, JSON.stringify(trimmedGraphData, null, 2), "utf-8");
console.log(`Trimmed graph saved to ${outputPath}`);