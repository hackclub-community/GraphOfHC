import 'dotenv/config';
import { drizzle, createPool } from 'drizzle-orm/postgres';

const pool = createPool(process.env.DATABASE_URL!);
export const db = drizzle({ client: pool });
