# Constellation
![Photo](https://user-cdn.hackclub-assets.com/019e49cc-4e31-727d-a479-86d52d0567bc/Screenshot%202026-05-21%20143923.png)
![Sveltekit](https://img.shields.io/badge/Made_with-Sveltekit-orange)
![Typescript](https://img.shields.io/badge/Made_with-TypeScript-blue)
![Go](https://img.shields.io/badge/Made_with-Go-blue)
![Postgres](https://img.shields.io/badge/Powered_by-Postgres-green)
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
The previous datagen in /scripts is being rewritten with a new engine, which would run on github actions, comprising of 4 steps
- Fetch (datagen/src/fetch.ts), fetches all new projects, does deduplication and is assisted by previously updated ids in metadata table
- Embedddings generation (WIP), fetches all projects without embeddings, divides into batches of 2k, fetches readmes and generates embeddings using pplx-embed-v1-4b and only stores first 1024 dimensions
- Graph gen- (WIP), uses directed KNN to generate graphs for the nodes that don't have a graph
- Rendering (WIP, mostly stolen from scripts/layout), recomputes entirely, no incremental, stores and compresses the final graph and sends it to R2 or Github

ALL of this will run on GH actions

# Scripts
Internal scripts for stuff
- pushToPostgres.ts takes an ndjson archive from ships api, and pushes it to postgres, --replace rewrites the entire db
- seedProccessedShipIds.ts updates metadata so fetcher doesn't behave improperly
- fixUpdats.ts fixes squashed updates from scripts
Rest can be found in scripts/README.md
## Contributing
If you have a nice logo then please dm me on slack hackclub/@TheUtkarsh8939, I am not a designer and I want to make sure that the logo aligns with the overall vision for the project.

**For Code:**
DM ME @utkarshimo or me@utkarshc.net

