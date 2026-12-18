import * as CSR from "./init/initialization"
import * as config from "./config"
const graph = CSR.main(config.DEFAULT_GRAPH_INPUT)
console.log("Graph loaded:")
console.log("Graph node count:", graph.nodeIndexToId.length)
console.log("Validation: ", Object.keys(graph.nodeIdToIndex).length)
console.log("Graph CSR neighbors count:", graph.CSR.neighbors.length)
console.log("Graph CSR offsets count:", graph.CSR.offsets.length)
console.log("Graph CSR weights count:", graph.CSR.weights.length)
