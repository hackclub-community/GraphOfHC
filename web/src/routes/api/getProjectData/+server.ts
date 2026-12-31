import * as schema from "@constellation/db";
import {db} from "$lib/db";
import {eq} from "drizzle-orm"; 
export async function GET({url}) {
    const projectId = url.searchParams.get("projectId");
    if (projectId === null || projectId === undefined || projectId === ""){
        return new Response("Missing projectId", { status: 400 });
    }

    const project = await db.select().from(schema.projects).where(eq(schema.projects.recordId, projectId));
    return new Response(JSON.stringify(project), {
        status: 200,
        headers: {
            "Content-Type": "application/json",
        },
    });
}