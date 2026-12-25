import * as CSRF from "./initialization";
export type Graph = CSRF.Graph;
export type CSR = CSRF.CSR;
export type AdjList = number[][];
export interface CommunalGraph extends Graph {
    CSR: CSRF.CSR & {
        communityOf: number[];
    };
}