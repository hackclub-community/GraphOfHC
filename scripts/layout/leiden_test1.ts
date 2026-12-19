import * as leiden from "./leiden";
import * as CSR from "./initialization";
import * as config from "./config"
const graph = CSR.main(config.DEFAULT_GRAPH_INPUT)
const communities = leiden.detectCommunities(graph.CSR, { resolution: 1, seed: 2702 })
console.log("Communities detected:")
console.log("Community count:", communities.communityCount)
console.log("Community assignments:", communities.communityOf)
console.log("Modularity:", communities.modularity)
const commieNodeCount = {} as Record<number, number>;
for (let i = 0; i < communities.communityOf.length; i++) {
    const communityId = communities.communityOf[i];
    commieNodeCount[communityId] = (commieNodeCount[communityId] || 0) + 1;
}
console.log("Community sizes:", commieNodeCount);