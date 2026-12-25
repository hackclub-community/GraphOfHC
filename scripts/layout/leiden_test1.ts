import * as leiden from "./leiden";
import { detectCommunitiesRecursive } from "./leidenRecursive";
import * as CSR from "./initialization";
import * as config from "./config"
import {getEntryFromId} from "./entriesReader"
const graph = CSR.main(config.DEFAULT_GRAPH_INPUT)
const communities = leiden.detectCommunities(graph.CSR, { resolution: 0.7, seed: 2702 })
console.log("Communities detected:")
console.log("Community count:", communities.communityCount)
console.log("Community assignments:", communities.communityOf)
console.log("Modularity:", communities.modularity)
const commieNodeCount = {} as Record<number, number>;
for (let i = 0; i < communities.communityOf.length; i++) {
    const communityId = communities.communityOf[i];
    commieNodeCount[communityId] = (commieNodeCount[communityId] || 0) + 1;
}
const totalNodes = communities.communityOf.length;
const avgNodesPerCommunity = totalNodes / communities.communityCount;
console.log("Average nodes per community:", avgNodesPerCommunity);
console.log("Largest community size:", Math.max(...Object.values(commieNodeCount)));
console.log("Avg excluding communities smaller than 5 nodes:", Object.values(commieNodeCount).filter(size => size >= 5).reduce((sum, size) => sum + size, 0) / Object.values(commieNodeCount).filter(size => size >= 5).length);
//Sample community 0
const commie0Nodes = communities.communityOf.map((comm, index) => comm === 0 ? index : -1).filter(index => index !== -1);
for (const nodeIndex of commie0Nodes) {
    const nodeId = graph.nodeIndexToId[nodeIndex];
    //Sample 20 entries
    if (Math.random() < 0.001){
    const entry = getEntryFromId(config.DEFAULT_ENTRIES_INPUT, nodeId);
        console.log(`Node ID: ${nodeId}, Github:`, entry?.code_url);
    }
}

console.log("\n--- Recursive Leiden (communities > 2000 split again) ---");
const recursive = detectCommunitiesRecursive(graph.CSR, { resolution: 0.4, seed: 2702 });
const recursiveCommunityOf = recursive.communityOf;
console.log("Recursive community count:", recursive.communityCount);
console.log("Recursive assignments length:", recursiveCommunityOf.length);

const recursiveCounts = {} as Record<number, number>;
for (let i = 0; i < recursiveCommunityOf.length; i++) {
    const communityId = recursiveCommunityOf[i];
    recursiveCounts[communityId] = (recursiveCounts[communityId] || 0) + 1;
}
console.log("Recursive largest community size:", Math.max(...Object.values(recursiveCounts)));
console.log("Recursive communities over 2000:", Object.values(recursiveCounts).filter(size => size > 2000).length);
