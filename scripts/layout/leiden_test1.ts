import * as leiden from "./leiden";
import * as CSR from "./initialization";
import * as config from "./config"
const graph = CSR.main(config.DEFAULT_GRAPH_INPUT)
const communities = leiden.detectCommunities(graph.CSR, { resolution: 0.1, seed: 2702 })
console.log("Communities detected:")
console.log("Community count:", communities.communityCount)
console.log("Community assignments:", communities.communityOf)
console.log("Modularity:", communities.modularity)
