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
const SHIPS_LAST_X_MONTHS = 0.5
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

    const wholeMonths = Math.trunc(SHIPS_LAST_X_MONTHS)
    const fractionalMonths = SHIPS_LAST_X_MONTHS - wholeMonths


    const dateXMonthsAgo = new Date(currentDate)
    dateXMonthsAgo.setMonth(dateXMonthsAgo.getMonth() - wholeMonths)

    if (fractionalMonths !== 0) {
        const fractionalDays = Math.round(fractionalMonths * 30)
        dateXMonthsAgo.setDate(dateXMonthsAgo.getDate() - fractionalDays)
    }

    const dateISO = dateXMonthsAgo.toISOString().split('T')[0] // Get only the date part (YYYY-MM-DD)
    return dateISO
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const getRetryDelayMs = (response: Response, rawBody: string): number => {
    const retryAfter = response.headers.get("retry-after")
    if (retryAfter) {
        const seconds = Number(retryAfter)
        if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
        const retryDate = Date.parse(retryAfter)
        if (Number.isFinite(retryDate)) return Math.max(0, retryDate - Date.now())
    }
    const match = rawBody.match(/Retry after (\d+) seconds?/i)
    if (match) return Number(match[1]) * 1000
    return 1000
}

const fetchShipsPage = async (cursor: string | null, date: string) => {
    const params = new URLSearchParams({
        "approved_at[gte]": date,
        "sort": "approved_at",
        "order": "desc",
        "limit": "100",
    })
    // Only pass cursor on follow-up requests; the API rejects cursor=null
    if (cursor !== null) params.set("cursor", cursor)

    const url = `${SHIPS_API_URL}?${params.toString()}`
    let response: Response
    let rawBody: string
    const MAX_ATTEMPTS = 6
    for (let attempt = 1; ; attempt++) {
        response = await fetch(url)
        rawBody = await response.text()
        const isTransient = response.status === 429 || response.status >= 500
        if (isTransient && attempt < MAX_ATTEMPTS) {
            const delayMs = response.status === 429
                ? getRetryDelayMs(response, rawBody)
                : Math.min(30000, 1000 * 2 ** (attempt - 1))
            console.warn(`Ships API request returned ${response.status}; retrying in ${Math.ceil(delayMs / 1000)}s (attempt ${attempt}/${MAX_ATTEMPTS})...`)
            await sleep(delayMs)
            continue
        }
        break
    }
    if (!response.ok) {
        throw new Error(`Ships API request failed (${response.status} ${response.statusText}): ${rawBody.slice(0, 500)}`)
    }

    let data: unknown
    try {
        data = JSON.parse(rawBody)
    } catch {
        throw new Error(`Ships API returned invalid JSON: ${rawBody.slice(0, 500)}`)
    }

    const payload = data as { data?: unknown; pagination?: { has_more?: unknown; next_cursor?: unknown } }
    if (!Array.isArray(payload.data) || !payload.pagination || typeof payload.pagination !== "object") {
        throw new Error(`Unexpected Ships API response shape: ${rawBody.slice(0, 500)}`)
    }
    return {
        ships: payload.data as ShipProject[],
        hasMore: payload.pagination.has_more === true,
        nextCursor: typeof payload.pagination.next_cursor === "string" ? payload.pagination.next_cursor : null,
    }
}
const fetchShips = async (date: string) => {
    const shipData: ShipProject[] = []
    let cursor: string | null = null
    const seenCursors = new Set<string>()
    while (true) {
        const page = await fetchShipsPage(cursor, date)
        shipData.push(...page.ships)
        if (!page.hasMore) break
        if (!page.nextCursor) {
            throw new Error("Ships API reported has_more=true but did not return next_cursor")
        }
        if (seenCursors.has(page.nextCursor)) {
            throw new Error("Ships API returned a repeated next_cursor; aborting pagination")
        }
        seenCursors.add(page.nextCursor)
        cursor = page.nextCursor
    }
    return shipData
}
const fetchShipsProjects = async () => {
    const date = calculateDate()
    const shipsProjects = await fetchShips(date)
    return shipsProjects
}
const deriveNameFromUrl = (codeUrl: string, fallback: string): string => {
    try {
        const parsed = new URL(codeUrl)
        const segment = parsed.pathname.split("/").filter(Boolean).pop()
        return segment || parsed.hostname || fallback
    } catch {
        const parts = codeUrl.split("/").filter(Boolean)
        return parts[parts.length - 1] || fallback
    }
}

const parseShipHours = (hours: unknown): number | null => {
    if (hours === null || hours === undefined || hours === "") return null
    const value = Number(hours)
    return Number.isFinite(value) ? value : null
}

const stackShipsProjects = (shipsProjects: ShipProject[]): stackedShips[] => {
    //What it does it check for duplicate projects based on code_url and stacks them together with their hours
    const stacked: stackedShips[] = []
    const projectMap = new Map<string, stackedShips>()
    let skippedNoUrl = 0
    let skippedNoProgram = 0
    let skippedInvalidHours = 0
    for (const project of shipsProjects) {
        const codeUrl = typeof project.code_url === "string" ? project.code_url.trim() : ""
        if (!codeUrl) {
            skippedNoUrl++
            continue
        }
        const programName = typeof project.program?.name === "string" && project.program.name.length > 0
            ? project.program.name
            : null
        const hours = parseShipHours(project.hours)
        if (programName === null) skippedNoProgram++
        if (hours === null) skippedInvalidHours++

        const existingProject = projectMap.get(codeUrl)
        if (existingProject) {
            if (hours !== null) existingProject.hours += hours
            if (programName !== null && hours !== null) {
                existingProject.stacks.set(programName, (existingProject.stacks.get(programName) ?? 0) + hours)
            }
        } else {
            const name = typeof project.name === "string" && project.name.trim().length > 0
                ? project.name
                : deriveNameFromUrl(codeUrl, project.id)
            const newProject: stackedShips = {
                ...project,
                code_url: codeUrl,
                name,
                description: project.description ?? "",
                demo_url: project.demo_url ?? project.archive?.demo_url ?? "",
                hours: hours ?? 0,
                stacks: new Map<string, number>(),
            }
            if (programName !== null && hours !== null) {
                newProject.stacks.set(programName, hours)
            }
            projectMap.set(codeUrl, newProject)
            stacked.push(newProject)
        }
    }
    if (skippedNoUrl > 0 || skippedNoProgram > 0 || skippedInvalidHours > 0) {
        console.warn(`Skipped ships with missing data: no code_url=${skippedNoUrl}, no program=${skippedNoProgram}, invalid hours=${skippedInvalidHours}`)
    }
    return stacked
}
const main = async () => {
    console.log(`Fetching projects from Ships API for the last ${SHIPS_LAST_X_MONTHS} months...`)
    const [shipsProjects, processedShipIds] = await Promise.all([
        fetchShipsProjects(),
        getProcessedShipIds(),
    ])
    // Only process ships that have not been counted in a previous run
    console.log(`Fetched ${shipsProjects.length} projects from Ships API, filtering out ${processedShipIds.size} already processed projects...`)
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
    console.log(`Found ${existingProject.length} existing projects in the database that match the fetched projects by code_url.`)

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
    console.log(`Identified ${newProjects.length} new projects to insert and ${existingProjectsMapWithNewShips.size} existing projects to update with new ships.`)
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
    console.log(`Inserted ${newProjects.length} new projects into the database.`)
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
console.log(`Updated ${existingProjectsMapWithNewShips.size} existing projects with new ships in the database.`)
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
        console.log(`Persisted ${processedWindowIds.length} processed ship IDs to prevent double-counting in future runs.`)
    // Log the run summary (gzipped + base64 encoded for varchar storage)
    const logMessage = `Upserted project with new ships, New projects = ${newProjects.length}, Total projects which had new ships=${existingProjectsMapWithNewShips.size}`
    const compressedLogMessage = gzipSync(logMessage).toString("base64")
    await db.insert(schema.logs).values({ message: compressedLogMessage }).execute()
    return
}

export { main }