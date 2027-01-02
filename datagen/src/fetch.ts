import * as schema from "@constellation/db"
import {db} from "./db.ts"
import {eq,inArray,sql} from "drizzle-orm"
import { createHash } from 'node:crypto';
import { gzipSync } from "node:zlib";

//TOTALLY HUMAN WRITTEN DOCS BTW: 
/* 
* This script is responsible for fetching new projects from Ships API and inserting them into database
Step 1: Fetch new projects from Ships v2
Since the ships API is paginated, first we need to loop through pages to get project in last x months
Step 2:Fetch all projects from db which have the same code url as the new projects fetched from ships API
(MD5ed because of the length of code urls and MD5 is indexed alredy in the db)
Step 3: Compare the new projects with the existing projects in the db and insert only the new projects into the db and also stack if it is a new ship but existing project
*/
export interface ShipProject {
    id: string;
    name: string;
    description: string;
    program: {
        id: string;
        name: string;
    };
    code_url: string;
  canonical_code_url: string;
  demo_url: string;
  archive: {
    code_url: string | null;
    demo_url: string | null;
  };
  screenshots: {
    url: string;
    width: number;
    height: number;
  }[];
  author: {
    display_name: string;
    slack_id: string;
    github_username: string;
    github_username_source: string;
};
country: {
    code: string;
    name: string;
  };
  hours: number;
  github_stars: number;
  approved_at: string;
  created_at: string;
  updated_at: string;
}
interface stackedShips extends ShipProject {
    stacks: Map<string, number> //{ysws:hrs}
}
interface YswsEntry {
  recordId: string;
  code_url: string | null;
  description: string;
  demo_url: string;
  ysws: Record<string, number>; //{ysws:hrs}
  name: string;
  creator: string;
  country: string;
  createdAt: string;
}
const SHIPS_LAST_X_MONTHS = 2
const SHIPS_API_URL = "https://ships.hackclub.com/api/v2/ships"
const SHIPS_SYNC_METADATA_KEY = "ships_sync_processed_ids"
function md5(text: string): string {
  return createHash('md5').update(text).digest('hex');
}
const getProcessedShipIds = async (): Promise<Set<string>> => {
    const rows = await db
        .select({ value: schema.graphMetadata.value })
        .from(schema.graphMetadata)
        .where(eq(schema.graphMetadata.key, SHIPS_SYNC_METADATA_KEY))
        .limit(1)
    const value = rows[0]?.value
    if (!Array.isArray(value)) return new Set()
    return new Set(value.filter((id): id is string => typeof id === "string"))
}
const calculateDate = () => {
    const currentDate = new Date()
    const dateXMonthsAgo = new Date(currentDate.setMonth(currentDate.getMonth() - SHIPS_LAST_X_MONTHS))
    const dateISO = dateXMonthsAgo.toISOString().split('T')[0] // Get only the date part (YYYY-MM-DD)
    return dateISO
}
const fetchShips = async (cursor: string | null, date: string) => {
    const shipData: ShipProject[] = []
  const response = await fetch(`${SHIPS_API_URL}?cursor=${cursor}&approved-at[gte]=${date}&sort=approved-at&order=desc&limit=100`)
  const data = await response.json()
  const hasMore = data.pagination.has_more
  const nextCursor = data.pagination.next_cursor
  shipData.push(...data.data)
  if (hasMore) {
    const moreData = await fetchShips(nextCursor, date)
    shipData.push(...moreData)
  }
  return shipData
}
const fetchShipsProjects = async () => {
    const date = calculateDate()
    const shipsProjects = await fetchShips(null, date)
    return shipsProjects
}
const stackShipsProjects = (shipsProjects: ShipProject[]): stackedShips[] => {
    //What it does it check for duplicate projects based on code_url and stacks them together with their hours
    const stacked: stackedShips[] = []
    const projectMap = new Map<string, stackedShips>()
    for (const project of shipsProjects) {
        if (projectMap.has(project.code_url)) {
            const existingProject = projectMap.get(project.code_url)!
            existingProject.hours += project.hours
            if(existingProject.stacks.get(project.program.name) !== undefined) {
                existingProject.stacks.set(project.program.name, existingProject.stacks.get(project.program.name)! + project.hours)
            }else{
                existingProject.stacks.set(project.program.name, project.hours)
            }
        } else {
            const newProject: stackedShips = {
                ...project,
                stacks: new Map<string, number>()
            }
            newProject.stacks.set(project.program.name, project.hours)
            projectMap.set(project.code_url, newProject)
            stacked.push(newProject)
        }
    }
    return stacked
}
const main = async () => {
    const [shipsProjects, processedShipIds] = await Promise.all([
        fetchShipsProjects(),
        getProcessedShipIds(),
    ])
    // Only process ships that have not been counted in a previous run
    const unseenShips = shipsProjects.filter(ship => !processedShipIds.has(ship.id))
    const stackedShips = stackShipsProjects(unseenShips)
    const codeUrlsMD5 = stackedShips.map(ship => md5(ship.code_url))
    const existingProject = codeUrlsMD5.length > 0
        ? await db.select().from(schema.projects).where(inArray(sql`md5(${schema.projects.codeUrl})`, codeUrlsMD5))
        : []
    const newProjects: YswsEntry[] = [] // <-- These will be inserted
    const existingProjectsMapWithNewShips = new Map<string, stackedShips>() // <-- These will be updated with new ships
    const inDbCodeUrls = existingProject.map(project => project.codeUrl)
    const inDbIdMap = existingProject.map(project => project.recordId)
    for (const ship of stackedShips) {
        const url = ship.code_url?.trim() ?? ""
        const matchesById = inDbIdMap.includes(ship.id)
        const matchesByUrl = inDbCodeUrls.includes(url)
        //IDs are never duplicated, so if it matches by ID, we can safely ignore it
        if (!matchesById && !matchesByUrl) {
            const newProject: YswsEntry = {
                recordId: ship.id,
                ysws: Object.fromEntries(ship.stacks),
                name: ship.name,
                creator: ship.author?.display_name ?? ship.author?.github_username ?? "",
                country: ship.country?.name ?? "",
                createdAt: ship.approved_at ?? ship.created_at ?? "",
                code_url: ship.code_url,
                description: ship.description,
                demo_url: ship.demo_url,
            }
            newProjects.push(newProject)
        } else if (!matchesById && matchesByUrl) {
            //Also append the stack in DB for the existing project with the new ship's hours
            const thisProjectInDb = existingProject.find(project => project.codeUrl === url)
            if (thisProjectInDb) {
                const existingStacks: Record<string, number> =
                    thisProjectInDb.ysws && typeof thisProjectInDb.ysws === "object" && !Array.isArray(thisProjectInDb.ysws)
                        ? { ...(thisProjectInDb.ysws as Record<string, number>) }
                        : {}
                for (const [programName, hours] of ship.stacks.entries()) {
                    const existingHours = Number(existingStacks[programName] ?? 0)
                    existingStacks[programName] = (Number.isFinite(existingHours) ? existingHours : 0) + hours
                }
                ship.stacks = new Map(Object.entries(existingStacks))
                existingProjectsMapWithNewShips.set(url, ship)
            }else{
                //Ignore case where the project is in DB but we can't find it by code_url, this should never happen but just in case
            }

        }
    }

    // Mass insert all new projects in a single query
    if (newProjects.length > 0) {
        const projectsToInsert = newProjects.map(project => {
            const createdAt = project.createdAt ? new Date(project.createdAt) : new Date()
            return {
                recordId: project.recordId,
                name: project.name,
                description: project.description,
                codeUrl: project.code_url ?? "",
                ysws: project.ysws,
                demoUrl: project.demo_url ?? "",
                creator: project.creator,
                country: project.country,
                createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
            }
        })
        await db.insert(schema.projects).values(projectsToInsert).onConflictDoNothing().execute()
    }

    // Mass update existing projects that received new ships in a single query
    if (existingProjectsMapWithNewShips.size > 0) {
        const updates = [...existingProjectsMapWithNewShips.entries()].map(([codeUrl, ship]) => ({
            code_url: codeUrl,
            ysws: Object.fromEntries(ship.stacks),
        }))
        await db.execute(sql`
            UPDATE ${schema.projects} AS p
            SET ysws = data.ysws
            FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS data(code_url text, ysws jsonb)
            WHERE p.code_url = data.code_url
        `)
    }

    // Persist the IDs currently in the fetch window so they are not counted again
    const processedWindowIds = shipsProjects.length > 0
        ? [...new Set(shipsProjects.map(ship => ship.id))]
        : [...processedShipIds]
    await db
        .insert(schema.graphMetadata)
        .values({ key: SHIPS_SYNC_METADATA_KEY, value: processedWindowIds })
        .onConflictDoUpdate({
            target: schema.graphMetadata.key,
            set: { value: processedWindowIds },
        })
        .execute()

    // Log the run summary (gzipped + base64 encoded for varchar storage)
    const logMessage = `Upserted project with new ships, New projects = ${newProjects.length}, Total projects which had new ships=${existingProjectsMapWithNewShips.size}`
    const compressedLogMessage = gzipSync(logMessage).toString("base64")
    await db.insert(schema.logs).values({ message: compressedLogMessage }).execute()
}

export { main }