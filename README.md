# Constellation
![Photo](https://user-cdn.hackclub-assets.com/019e49cc-4e31-727d-a479-86d52d0567bc/Screenshot%202026-05-21%20143923.png)
![Sveltekit](https://img.shields.io/badge/Made_with-Sveltekit-orange)
![Typescript](https://img.shields.io/badge/Made_with-TypeScript-blue)
![Go](https://img.shields.io/badge/Made_with-Go-blue)
![Neo4j](https://img.shields.io/badge/Powered_by-Neo4j-green)
![Hackclub](https://img.shields.io/badge/For-Hack_Club-red)
![License](https://img.shields.io/badge/License-GPLv3-blue)
A project made by [@utkarshimo](). A massive graph of over 60 thousand projects ever submitted to hackclub database. With over 3.1 Million edges formed by embedding the project descriptions using Perplexity's pplx-4b-embed model and connecting projects with a cosine similarity of 0.4 or higher. The graph is visualised using a custom-built WebGL interface, allowing users to explore the relationships between projects in an interactive and intuitive way. The project is open-source and available on GitHub for anyone to explore and contribute to. The code is written in Go and Typescript, and the graph data is stored in a Neo4j database as well as a local .json file. 

## Inspiration
I wanted to make a recommendation system for hackclub projects, and I thought that a graph would be a great way to represent the relationships between projects. The core data generation system found in `/scripts` is used and in future will be used to make a database for search and reccomendation using pgvector

## Work In Progress
- Implementing a recommendation system using the graph data and pgvector algorithms.
- Add a newsletter kinda thing?
- Use hackclub auth and ships api to allow users to save projects to their profile and get personalized recommendations.
- Add more features to the graph, such as project tags and user starring.

## Data Generation
The data generation process involves several steps:
1. **Data Collection**: The project data is collected from the Hack Club database, which contains information about all the projects ever submitted to Hack Club. The data is then cleaned to remove duplicate entries and irrelevant information.
- Code in `scripts/zzz_fetchData.ts`

2. **Readme fetch**: Every project whose description is less than 100 words gets its readme fetched and cleaned
- Code in `scripts/zzz_generateReadmeDelta.ts` (Create a /generated/readmes.json b4 running this)
- Originally the code was in `scripts/zzz_fetchReadme.ts` but I moved it to `zzz_generateReadmeDelta.ts` to only fetch readmes for projects that need it, instead of fetching readmes for all projects every time, the new file is also parallelized to fetch readmes faster and use more bandwidth.
(EST: 45mins-2hr depending on your internet)
3. **Embedding Generation**: The cleaned project descriptions are then embedded using Perplexity's pplx-4b-embed model. This process converts the textual descriptions into high-dimensional vectors that can be used to measure similarity between projects.
- Code in `scripts/zzz_generateEmbeddings.ts` (Parallelized to speed up the embedding generation process)
(EST Time: 15mins)

4. **Graph Construction**: The embedded vectors are then used to construct a graph where each node represents a project and edges are formed between projects that have a cosine similarity of 0.4 or higher. This results in a graph with over 36 thousand nodes and 160k edges.
- Code in `scripts/zzz_buildGraph.go`(Paralleized to speed up the graph construction process)
- Originally the graph construction code was in `scripts/buildGraph.ts` but due to node.js limitations in parallelization and file handling(especially with large files), I moved the graph construction code to Go, which allows for better performance and easier handling of large data sets.
(EST Time: 4hrs on my rpi 5b)
<!-- 5. **Visual Generation**: The graph is pre rendered so the broswer does not have to handle it, the positions are calculated using custom algorithms and is really customizable, allowing for different layouts and visual styles to be applied to the graph.
- Code in `scripts/zzz_generateRenderData.ts` (Generates the visual data for the graph, such as node positions and edge connections, and stores it in a .json file for use in the frontend) -->
5. **Visual Generation**: A fully custom system where Leiden community detection is ran on projects, then supernodes are made, using forceatlas2 they are positioned and finally each supernode is force atlassed in itself, code in scripts/layout
6. **Data Storage(Optional)**: The graph data is stored in a Neo4j database, which allows for efficient querying and analysis of the graph structure. Additionally, the graph data is also stored in a local .json file for easy access and backup.
- Code in `scripts/zzz_neo4jLoader.ts` (Stores the graph data in Neo4j)

7. **Running the server**: The server is made using sveltekit, just do npm run dev and go to localhost:5173 to see the graph in action, you can click on the nodes to see the project details and explore the relationships between projects.

## Generating Data
To generate the graph data, you can run the following commands in the terminal in order
- `scripts/zzz_fetchData.ts` (Fetches the project data from the Hack Club database and cleans it)
- Create Generated/readmes.json (This file will store the readmes for projects that need it, it should be an empty json object {})
- `scripts/zzz_generateReadmeDelta.ts` (Fetches the readmes for projects that need it and cleans them)
- `scripts/zzz_generateEmbeddings.ts` (Generates the embeddings for the project descriptions using Perplexity's pplx-4b-embed model)
- `scripts/zzz_buildGraph.go` (Constructs the graph based on the embeddings and cosine similarity)
- `scripts/zzz_generateRenderData.ts` (Generates the visual data for the graph, such as node positions and edge connections, and stores it in a .json file for use in the frontend)

## Optional Scripts
- `scripts/zzz_neo4jLoader.ts` (Stores the graph data in Neo4j, you need to have a Neo4j instance running and update the connection details in the code before running this script)
- `scripts/zzz_generateYswsDelta.ts && zzz_mergeReadmes.ts` (Scripts made to automate a few updating tasks, these dont serve much purpose)
- `scripts/zzz_getAllYsws.ts` (Uses ysws_entries.json to find every ysws there)

## Contributing
If you have a nice logo then please dm me on slack hackclub/@TheUtkarsh8939, I am not a designer and I want to make sure that the logo aligns with the overall vision for the project.

**For Code:**
DM ME @utkarshimo or me@utkarshc.net

