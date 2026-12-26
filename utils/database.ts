import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { normalizeStoredText } from './sanitize.js';
import { sumPaidPaymentAmount } from './paymentTotals.js';
const { Pool } = pg;

import { parseTeamMembersSetting, TEAM_MEMBERS_SETTINGS_KEY } from './teamMembers.js';

interface CaseTemplate {
  id: string;
  name: string;
  description?: string;
  required_documents: any[];
  reminder_interval_days: number;
  administrative_silence_days: number;
  assigned_team_member?: string;
  created_at: string;
  updated_at: string;
}

interface Client {
  id: string;
  first_name: string;
  last_name: string;
  file_name?: string;
  parent_name?: string;
  email?: string;
  phone?: string;
  case_template_id?: string;
  case_type?: string;
  details?: string;
  required_documents: any[];
  reminder_interval_days: number;
  administrative_silence_days: number;
  payment: any;
  submitted_to_immigration: boolean;
  /** Manual APPEAL modal bucket: Appeals (not automatic). */
  recurso_in_appeals_box?: boolean;
  application_date?: string;
  custom_reminder_date?: string;
  notifications: any[];
  additional_docs_required: boolean;
  notes?: string;
  additional_documents?: any[];
  requested_documents?: any[];
  requested_documents_reminder_duration_days?: number;
  requested_documents_reminder_interval_days?: number;
  requested_documents_last_reminder_date?: string;
  aportar_documentacion?: any[];
  requerimiento?: any[];
  resolucion?: any[];
  justificante_presentacion?: any[];
  created_at: string;
  updated_at: string;
}

interface User {
  id: string;
  firebase_uid: string;
  email: string;
  name?: string;
  role: 'admin' | 'user';
  active: boolean;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

class DatabaseAdapter {
  private pool: pg.Pool | null = null;
  private usePostgres: boolean = false;
  private dataDir: string;
  private templatesFile: string;
  private clientsFile: string;
  private usersFile: string;
  private uploadsDir: string;
  private templates: Map<string, CaseTemplate>;
  private clients: Map<string, Client>;
  private users: Map<string, User>;
  private templateCounter: number = 0;
  private clientCounter: number = 0;
  private userCounter: number = 0;
  private dbInitialized: Promise<void> | null = null;

  constructor() {
    this.dataDir = join(__dirname, '../../data');
    this.templatesFile = join(this.dataDir, 'templates.json');
    this.clientsFile = join(this.dataDir, 'clients.json');
    this.usersFile = join(this.dataDir, 'users.json');
    this.uploadsDir = join(this.dataDir, 'uploads');
    
    this.templates = new Map();
    this.clients = new Map();
    this.users = new Map();

    // Check if DATABASE_URL is set (Railway provides this automatically)
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl) {
      this.usePostgres = true;
      this.pool = new Pool({
        connectionString: databaseUrl,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
        max: 20, // Maximum pool size
        // No floor of idle connections: the Postgres HA proxy drops connections
        // idle for ~30 min, and a kept-open idle client would be cut every time.
        min: 0,
        idleTimeoutMillis: 30000, // Close idle connections after 30s
        connectionTimeoutMillis: 10000, // Private network can be slow right after boot
        keepAlive: true,
      });
      // An idle client dropped by the server (proxy timeout, failover, restart)
      // emits 'error' on the pool. Without a listener Node crashes the process.
      // The pool already discards the broken client; the next query opens a new one.
      this.pool.on('error', (err) => {
        console.error('⚠️ PostgreSQL idle client error (client discarded):', err.message);
      });
      // Initialize database and store the promise
      this.dbInitialized = this.initPostgres();
    } else {
      // Use file-based storage for local development
      this.initFileStorage();
      this.dbInitialized = Promise.resolve();
    }
  }

  // Ensure database is initialized before queries
  private async ensureInitialized() {
    if (this.dbInitialized) {
      await this.dbInitialized;
    }
  }

  private async initPostgres() {
    if (!this.pool) return;

    try {
      // Test connection first
      console.log('🔌 Testing PostgreSQL connection...');
      // Retry: right after a deploy the private network or the DB proxy may not
      // be reachable yet. Falling back on the first failure serves empty data.
      const maxAttempts = 6;
      for (let attempt = 1; ; attempt++) {
        try {
          await this.pool.query('SELECT NOW()');
          break;
        } catch (err: any) {
          if (attempt >= maxAttempts) throw err;
          const delay = Math.min(2000 * attempt, 10000);
          console.warn(`⚠️ PostgreSQL connection attempt ${attempt}/${maxAttempts} failed (${err.message || err.code || err}); retrying in ${delay}ms`);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
      console.log('✅ PostgreSQL connection successful');

      // Create tables if they don't exist
      console.log('📋 Creating database tables...');
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS case_templates (
          id VARCHAR(255) PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          description TEXT,
          required_documents JSONB,
          reminder_interval_days INTEGER DEFAULT 10,
          administrative_silence_days INTEGER DEFAULT 60,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS clients (
          id VARCHAR(255) PRIMARY KEY,
          first_name VARCHAR(255) NOT NULL,
          last_name VARCHAR(255) NOT NULL,
          file_name VARCHAR(255),
          parent_name VARCHAR(255),
          email VARCHAR(255),
          phone VARCHAR(255),
          case_template_id VARCHAR(255),
          case_type VARCHAR(255),
          details TEXT,
          required_documents JSONB,
          reminder_interval_days INTEGER DEFAULT 10,
          administrative_silence_days INTEGER DEFAULT 60,
          payment JSONB,
          submitted_to_immigration BOOLEAN DEFAULT FALSE,
          application_date TIMESTAMP,
          custom_reminder_date TIMESTAMP,
          notifications JSONB,
          additional_docs_required BOOLEAN DEFAULT FALSE,
          notes TEXT,
          additional_documents JSONB,
          requested_documents JSONB,
          requested_documents_reminder_duration_days INTEGER DEFAULT 10,
          requested_documents_reminder_interval_days INTEGER DEFAULT 3,
          requested_documents_last_reminder_date TIMESTAMP,
          aportar_documentacion JSONB,
          requerimiento JSONB,
          resolucion JSONB,
          justificante_presentacion JSONB,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id VARCHAR(255) PRIMARY KEY,
          firebase_uid VARCHAR(255) UNIQUE NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          name VARCHAR(255),
          role VARCHAR(50) DEFAULT 'user',
          active BOOLEAN DEFAULT TRUE,
          created_by VARCHAR(255),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS settings (
          key VARCHAR(255) PRIMARY KEY,
          value TEXT NOT NULL,
          updated_by VARCHAR(255),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS reminders (
          id VARCHAR(255) PRIMARY KEY,
          client_id VARCHAR(255),
          client_name VARCHAR(255) NOT NULL,
          client_surname VARCHAR(255) NOT NULL,
          phone VARCHAR(255),
          reminder_date TIMESTAMP NOT NULL,
          notes TEXT,
          reminder_type VARCHAR(50),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS team_tasks (
          id VARCHAR(255) PRIMARY KEY,
          team_member VARCHAR(50) NOT NULL,
          title TEXT NOT NULL,
          notes TEXT,
          done BOOLEAN DEFAULT false,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS appointments (
          id VARCHAR(255) PRIMARY KEY,
          title VARCHAR(255) NOT NULL,
          client_name VARCHAR(255) NOT NULL,
          client_surname VARCHAR(255),
          phone VARCHAR(255),
          email VARCHAR(255),
          appointment_date TIMESTAMP NOT NULL,
          duration_minutes INTEGER DEFAULT 30,
          color VARCHAR(20) NOT NULL DEFAULT 'blue',
          notes TEXT,
          source VARCHAR(20) DEFAULT 'manual',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      
      // Add reminder_type column if it doesn't exist (for existing databases)
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'reminders' AND column_name = 'reminder_type'
          ) THEN
            ALTER TABLE reminders ADD COLUMN reminder_type VARCHAR(50);
          END IF;
        END $$;
      `);
      
      // Add team_member column for reminder assignment
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'reminders' AND column_name = 'team_member'
          ) THEN
            ALTER TABLE reminders ADD COLUMN team_member VARCHAR(50);
          END IF;
        END $$;
      `);

      // Add done flag so assigned reminders can be completed like team tasks
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'reminders' AND column_name = 'done'
          ) THEN
            ALTER TABLE reminders ADD COLUMN done BOOLEAN DEFAULT false;
          END IF;
        END $$;
      `);

      // Archive flag for reminders shown as team tasks
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'reminders' AND column_name = 'archived'
          ) THEN
            ALTER TABLE reminders ADD COLUMN archived BOOLEAN DEFAULT false;
          END IF;
        END $$;
      `);

      // Archive flag for team tasks
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'team_tasks' AND column_name = 'archived'
          ) THEN
            ALTER TABLE team_tasks ADD COLUMN archived BOOLEAN DEFAULT false;
          END IF;
        END $$;
      `);

      // Optional deadline for team tasks
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'team_tasks' AND column_name = 'deadline'
          ) THEN
            ALTER TABLE team_tasks ADD COLUMN deadline TIMESTAMP;
          END IF;
        END $$;
      `);
      
      // Add migration to make client_id nullable if it exists as NOT NULL
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'reminders' 
            AND column_name = 'client_id' 
            AND is_nullable = 'NO'
          ) THEN
            ALTER TABLE reminders ALTER COLUMN client_id DROP NOT NULL;
          END IF;
        END $$;
      `);
      
      // Add custom_reminder_date column if it doesn't exist (for existing databases)
      // Use DO block to handle cases where column might already exist
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'clients' AND column_name = 'custom_reminder_date'
          ) THEN
            ALTER TABLE clients ADD COLUMN custom_reminder_date TIMESTAMP;
          END IF;
        END $$;
      `);

      // Add requested_documents columns if they don't exist (for existing databases)
      await this.pool.query(`
        DO $$ 
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'requested_documents'
          ) THEN
            ALTER TABLE clients ADD COLUMN requested_documents JSONB;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'requested_documents_reminder_duration_days'
          ) THEN
            ALTER TABLE clients ADD COLUMN requested_documents_reminder_duration_days INTEGER DEFAULT 10;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'requested_documents_reminder_interval_days'
          ) THEN
            ALTER TABLE clients ADD COLUMN requested_documents_reminder_interval_days INTEGER DEFAULT 3;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'requested_documents_last_reminder_date'
          ) THEN
            ALTER TABLE clients ADD COLUMN requested_documents_last_reminder_date TIMESTAMP;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'aportar_documentacion'
          ) THEN
            ALTER TABLE clients ADD COLUMN aportar_documentacion JSONB;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'requerimiento'
          ) THEN
            ALTER TABLE clients ADD COLUMN requerimiento JSONB;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
              WHERE table_name = 'clients' AND column_name = 'resolucion'
          ) THEN
            ALTER TABLE clients ADD COLUMN resolucion JSONB;
          END IF;
          
          -- Add justificante_presentacion column if it doesn't exist
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'clients' AND column_name = 'justificante_presentacion'
          ) THEN
            ALTER TABLE clients ADD COLUMN justificante_presentacion JSONB;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'clients' AND column_name = 'recurso_in_appeals_box'
          ) THEN
            ALTER TABLE clients ADD COLUMN recurso_in_appeals_box BOOLEAN DEFAULT FALSE;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'clients' AND column_name = 'file_name'
          ) THEN
            ALTER TABLE clients ADD COLUMN file_name VARCHAR(255);
          END IF;
        END $$;
      `);

      await this.pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'case_templates' AND column_name = 'assigned_team_member'
          ) THEN
            ALTER TABLE case_templates ADD COLUMN assigned_team_member VARCHAR(50);
          END IF;
        END $$;
      `);

      // Create indexes for performance optimization
      console.log('📊 Creating database indexes for performance...');
      
      // Clients table indexes
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_clients_created_at ON clients(created_at DESC);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_clients_case_template_id ON clients(case_template_id) WHERE case_template_id IS NOT NULL;
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_clients_email ON clients(email) WHERE email IS NOT NULL;
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_clients_application_date ON clients(application_date) WHERE application_date IS NOT NULL;
      `);
      
      // Users table indexes
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_users_firebase_uid ON users(firebase_uid);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_users_role ON users(role) WHERE role IS NOT NULL;
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_users_active ON users(active) WHERE active = true;
      `);
      
      // Case templates table indexes
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_templates_created_at ON case_templates(created_at DESC);
      `);
      
      // Reminders table indexes
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_reminders_client_id ON reminders(client_id) WHERE client_id IS NOT NULL;
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_reminders_reminder_date ON reminders(reminder_date);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_reminders_reminder_type ON reminders(reminder_type) WHERE reminder_type IS NOT NULL;
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_team_tasks_team_member ON team_tasks(team_member);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_team_tasks_done ON team_tasks(done);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments(appointment_date);
      `);
      await this.pool.query(`
        CREATE INDEX IF NOT EXISTS idx_appointments_color ON appointments(color);
      `);
      
      console.log('✅ Database indexes created successfully');
      console.log('✅ PostgreSQL database initialized and tables created');
    } catch (error: any) {
      console.error('❌ Error initializing PostgreSQL:', error.message);
      console.error('Full error:', error);
      // Don't throw - fall back to file storage if database fails
      console.warn('⚠️ Falling back to file-based storage');
      this.usePostgres = false;
      this.pool = null;
      this.initFileStorage();
    }
  }

  private initFileStorage() {
    // Ensure directories exist
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true });
    }
    if (!existsSync(this.uploadsDir)) {
      mkdirSync(this.uploadsDir, { recursive: true });
    }

    // Load existing data
    this.loadData();
    console.log('✅ File-based storage initialized');
  }

  private loadData() {
    try {
      // Load templates
      if (existsSync(this.templatesFile)) {
        const templatesData = JSON.parse(readFileSync(this.templatesFile, 'utf-8'));
        if (Array.isArray(templatesData)) {
          templatesData.forEach((template: CaseTemplate) => {
            this.templates.set(template.id, template);
            const match = template.id.match(/template_(\d+)_/);
            if (match) {
              const num = parseInt(match[1], 10);
              if (num > this.templateCounter) this.templateCounter = num;
            }
          });
        }
      }

      // Load clients
      if (existsSync(this.clientsFile)) {
        const clientsData = JSON.parse(readFileSync(this.clientsFile, 'utf-8'));
        if (Array.isArray(clientsData)) {
          clientsData.forEach((client: Client) => {
            this.clients.set(client.id, client);
            const match = client.id.match(/client_(\d+)_/);
            if (match) {
              const num = parseInt(match[1], 10);
              if (num > this.clientCounter) this.clientCounter = num;
            }
          });
        }
      }

      // Load users
      if (existsSync(this.usersFile)) {
        const usersData = JSON.parse(readFileSync(this.usersFile, 'utf-8'));
        if (Array.isArray(usersData)) {
          usersData.forEach((user: User) => {
            this.users.set(user.id, user);
            const match = user.id.match(/user_(\d+)_/);
            if (match) {
              const num = parseInt(match[1], 10);
              if (num > this.userCounter) this.userCounter = num;
            }
          });
        }
      }
    } catch (error) {
      console.error('Error loading data:', error);
    }
  }

  private saveTemplates() {
    if (this.usePostgres) return; // PostgreSQL handles persistence automatically
    try {
      const templatesArray = Array.from(this.templates.values());
      writeFileSync(this.templatesFile, JSON.stringify(templatesArray, null, 2), 'utf-8');
    } catch (error) {
      console.error('Error saving templates:', error);
    }
  }

  private saveClients() {
    if (this.usePostgres) return; // PostgreSQL handles persistence automatically
    try {
      const clientsArray = Array.from(this.clients.values());
      writeFileSync(this.clientsFile, JSON.stringify(clientsArray, null, 2), 'utf-8');
    } catch (error) {
      console.error('Error saving clients:', error);
    }
  }

  private saveUsers() {
    if (this.usePostgres) return; // PostgreSQL handles persistence automatically
    try {
      const usersArray = Array.from(this.users.values());
      writeFileSync(this.usersFile, JSON.stringify(usersArray, null, 2), 'utf-8');
    } catch (error) {
      console.error('Error saving users:', error);
    }
  }

  getUploadsDir(): string {
    // For Railway, use /data/uploads (Railway Volume mount point)
    // For local, use relative path
    let uploadsPath: string;
    if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
      uploadsPath = join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'uploads');
    } else {
      uploadsPath = this.uploadsDir;
    }
    
    // Ensure directory exists
    if (!existsSync(uploadsPath)) {
      mkdirSync(uploadsPath, { recursive: true });
    }
    
    return uploadsPath;
  }

  // Templates
  async insertTemplate(data: Omit<CaseTemplate, 'id' | 'created_at' | 'updated_at'>): Promise<CaseTemplate> {
    await this.ensureInitialized();
    const id = `template_${++this.templateCounter}_${Date.now()}`;
    const now = new Date().toISOString();
    const template: CaseTemplate = {
      ...data,
      id,
      created_at: now,
      updated_at: now,
    };

    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO case_templates (id, name, description, required_documents, reminder_interval_days, administrative_silence_days, assigned_team_member, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          template.id,
          template.name,
          template.description || null,
          JSON.stringify(template.required_documents),
          template.reminder_interval_days,
          template.administrative_silence_days,
          template.assigned_team_member || null,
          template.created_at,
          template.updated_at,
        ]
      );
    } else {
      this.templates.set(id, template);
      this.saveTemplates();
    }

    return template;
  }

  async getTemplates(): Promise<CaseTemplate[]> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM case_templates ORDER BY created_at DESC');
      return result.rows.map((row: any) => ({
        ...row,
        required_documents: this.safeParseJson(row.required_documents, []),
      }));
    }
    return Array.from(this.templates.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  }

  async getTemplatesPaginated(limit: number = 25, offset: number = 0, search?: string): Promise<{ templates: CaseTemplate[]; total: number }> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      let countQuery = 'SELECT COUNT(*) as total FROM case_templates';
      let dataQuery = 'SELECT * FROM case_templates';
      const queryParams: any[] = [];
      let paramCount = 1;
      
      if (search && search.trim()) {
        const searchTerm = `%${search.trim().toLowerCase()}%`;
        const whereClause = `WHERE 
          LOWER(name) LIKE $${paramCount} OR
          LOWER(description) LIKE $${paramCount}`;
        countQuery += ` ${whereClause}`;
        dataQuery += ` ${whereClause}`;
        queryParams.push(searchTerm);
        paramCount++;
      }
      
      dataQuery += ` ORDER BY created_at DESC LIMIT $${paramCount} OFFSET $${paramCount + 1}`;
      queryParams.push(limit, offset);
      
      const countResult = await this.pool.query(countQuery, queryParams.slice(0, paramCount - 1));
      const total = parseInt(countResult.rows[0].total, 10);
      
      const result = await this.pool.query(dataQuery, queryParams);
      const templates = result.rows.map((row: any) => ({
        ...row,
        required_documents: this.safeParseJson(row.required_documents, []),
      }));
      return { templates, total };
    }
    let allTemplates = Array.from(this.templates.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
    
    // Apply search filter for file-based storage
    if (search && search.trim()) {
      const query = search.trim().toLowerCase();
      allTemplates = allTemplates.filter((template) => {
        const name = (template.name || '').toLowerCase();
        const description = (template.description || '').toLowerCase();
        
        return name.includes(query) || description.includes(query);
      });
    }
    
    const total = allTemplates.length;
    const templates = allTemplates.slice(offset, offset + limit);
    return { templates, total };
  }

  async getTemplate(id: string): Promise<CaseTemplate | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM case_templates WHERE id = $1', [id]);
      if (result.rows.length === 0) return null;
      const row = result.rows[0];
      return {
        ...row,
        required_documents: this.safeParseJson(row.required_documents, []),
      };
    }
    return this.templates.get(id) || null;
  }

  async updateTemplate(id: string, data: Partial<CaseTemplate>): Promise<CaseTemplate | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const updates: string[] = [];
      const values: any[] = [];
      let paramCount = 1;

      if (data.name !== undefined) {
        updates.push(`name = $${paramCount++}`);
        values.push(data.name);
      }
      if (data.description !== undefined) {
        updates.push(`description = $${paramCount++}`);
        values.push(data.description);
      }
      if (data.required_documents !== undefined) {
        updates.push(`required_documents = $${paramCount++}`);
        values.push(JSON.stringify(data.required_documents));
      }
      if (data.reminder_interval_days !== undefined) {
        updates.push(`reminder_interval_days = $${paramCount++}`);
        values.push(data.reminder_interval_days);
      }
      if (data.administrative_silence_days !== undefined) {
        updates.push(`administrative_silence_days = $${paramCount++}`);
        values.push(data.administrative_silence_days);
      }
      if (data.assigned_team_member !== undefined) {
        updates.push(`assigned_team_member = $${paramCount++}`);
        values.push(data.assigned_team_member);
      }

      updates.push(`updated_at = CURRENT_TIMESTAMP`);
      values.push(id);

      await this.pool.query(
        `UPDATE case_templates SET ${updates.join(', ')} WHERE id = $${paramCount}`,
        values
      );

      return this.getTemplate(id);
    }

    const template = this.templates.get(id);
    if (!template) return null;
    const updated = { ...template, ...data, updated_at: new Date().toISOString() };
    this.templates.set(id, updated);
    this.saveTemplates();
    return updated;
  }

  async deleteTemplate(id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('DELETE FROM case_templates WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    }

    const deleted = this.templates.delete(id);
    if (deleted) {
      this.saveTemplates();
    }
    return deleted;
  }

  // Clients
  async insertClient(data: Omit<Client, 'id' | 'created_at' | 'updated_at'>): Promise<Client> {
    await this.ensureInitialized();
    const id = `client_${++this.clientCounter}_${Date.now()}`;
    const now = new Date().toISOString();
    const client: Client = {
      ...data,
      id,
      created_at: now,
      updated_at: now,
    };

    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO clients (id, first_name, last_name, file_name, parent_name, email, phone, case_template_id, case_type, details,
         required_documents, reminder_interval_days, administrative_silence_days, payment, 
         submitted_to_immigration, application_date, custom_reminder_date, notifications, additional_docs_required, 
         notes, additional_documents, requested_documents,          requested_documents_reminder_duration_days, 
         requested_documents_reminder_interval_days, requested_documents_last_reminder_date, 
         aportar_documentacion, requerimiento, resolucion, justificante_presentacion, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)`,
        [
          client.id,
          client.first_name,
          client.last_name,
          client.file_name || null,
          client.parent_name || null,
          client.email || null,
          client.phone || null,
          client.case_template_id || null,
          client.case_type || null,
          client.details || null,
          JSON.stringify(client.required_documents),
          client.reminder_interval_days,
          client.administrative_silence_days,
          JSON.stringify(client.payment),
          client.submitted_to_immigration,
          client.application_date || null,
          client.custom_reminder_date || null,
          JSON.stringify(client.notifications),
          client.additional_docs_required,
          client.notes || null,
          JSON.stringify(client.additional_documents || []),
          JSON.stringify((client as any).requested_documents || []),
          (client as any).requested_documents_reminder_duration_days || 10,
          (client as any).requested_documents_reminder_interval_days || 3,
          (client as any).requested_documents_last_reminder_date || null,
          JSON.stringify((client as any).aportar_documentacion || []),
          JSON.stringify((client as any).requerimiento || []),
          JSON.stringify((client as any).resolucion || []),
          JSON.stringify((client as any).justificante_presentacion || []),
          client.created_at,
          client.updated_at,
        ]
      );
    } else {
      this.clients.set(id, client);
      this.saveClients();
    }

    return client;
  }

  async getClients(): Promise<Client[]> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM clients ORDER BY created_at DESC');
      return result.rows.map((row: any) => this.parseClientRow(row));
    }
    return Array.from(this.clients.values())
      .map((c) => this.normalizeClientTextFields(c))
      .sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  }

  async getClientsPaginated(limit: number = 25, offset: number = 0, search?: string): Promise<{ clients: Client[]; total: number }> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      let countQuery = 'SELECT COUNT(*) as total FROM clients';
      let dataQuery = 'SELECT * FROM clients';
      const queryParams: any[] = [];
      let paramCount = 1;
      
      if (search && search.trim()) {
        const searchTerm = `%${search.trim().toLowerCase()}%`;
        const whereClause = `WHERE 
          LOWER(first_name) LIKE $${paramCount} OR
          LOWER(last_name) LIKE $${paramCount} OR
          LOWER(COALESCE(file_name, '')) LIKE $${paramCount} OR
          LOWER(first_name || ' ' || last_name) LIKE $${paramCount} OR
          LOWER(email) LIKE $${paramCount} OR
          LOWER(phone) LIKE $${paramCount} OR
          LOWER(case_type) LIKE $${paramCount} OR
          LOWER(parent_name) LIKE $${paramCount}`;
        countQuery += ` ${whereClause}`;
        dataQuery += ` ${whereClause}`;
        queryParams.push(searchTerm);
        paramCount++;
      }
      
      dataQuery += ` ORDER BY created_at DESC LIMIT $${paramCount} OFFSET $${paramCount + 1}`;
      queryParams.push(limit, offset);
      
      const countResult = await this.pool.query(countQuery, queryParams.slice(0, paramCount - 1));
      const total = parseInt(countResult.rows[0].total, 10);
      
      const result = await this.pool.query(dataQuery, queryParams);
      const clients = result.rows.map((row: any) => this.parseClientRow(row));
      return { clients, total };
    }
    let allClients = Array.from(this.clients.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
    
    // Apply search filter for file-based storage
    if (search && search.trim()) {
      const query = search.trim().toLowerCase();
      allClients = allClients.filter((client) => {
        const firstName = (client.first_name || '').toLowerCase();
        const lastName = (client.last_name || '').toLowerCase();
        const fileName = (client.file_name || '').toLowerCase();
        const fullName = `${firstName} ${lastName}`.trim();
        const email = (client.email || '').toLowerCase();
        const phone = (client.phone || '').toLowerCase();
        const caseType = (client.case_type || '').toLowerCase();
        const parentName = (client.parent_name || '').toLowerCase();
        
        return (
          firstName.includes(query) ||
          lastName.includes(query) ||
          fileName.includes(query) ||
          fullName.includes(query) ||
          email.includes(query) ||
          phone.includes(query) ||
          caseType.includes(query) ||
          parentName.includes(query)
        );
      });
    }
    
    const total = allClients.length;
    const clients = allClients.slice(offset, offset + limit);
    return { clients, total };
  }

  async getClient(id: string): Promise<Client | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM clients WHERE id = $1', [id]);
      if (result.rows.length === 0) return null;
      return this.parseClientRow(result.rows[0]);
    }
    const client = this.clients.get(id);
    return client ? this.normalizeClientTextFields(client) : null;
  }

  /**
   * Optimized JSON parsing helper - only parses if string, returns object as-is
   * This avoids unnecessary parsing when PostgreSQL returns JSONB as objects
   */
  private safeParseJson<T>(value: any, defaultValue: T): T {
    if (value === null || value === undefined) {
      return defaultValue;
    }
    // If already an object/array, return as-is (PostgreSQL JSONB returns objects)
    if (typeof value === 'object' && !Array.isArray(value) || Array.isArray(value)) {
      return value as T;
    }
    // Only parse if it's a string
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as T;
      } catch {
        return defaultValue;
      }
    }
    return defaultValue;
  }

  private normalizeClientTextFields(client: Client): Client {
    return {
      ...client,
      details: normalizeStoredText(client.details) ?? client.details,
      notes: normalizeStoredText(client.notes) ?? client.notes,
    };
  }

  private parseClientRow(row: any): Client {
    return this.normalizeClientTextFields({
      ...row,
      required_documents: this.safeParseJson(row.required_documents, []),
      payment: this.safeParseJson(row.payment, {}),
      notifications: this.safeParseJson(row.notifications, []),
      additional_documents: this.safeParseJson(row.additional_documents, []),
      requested_documents: this.safeParseJson(row.requested_documents, []),
      requested_documents_reminder_duration_days: row.requested_documents_reminder_duration_days || 10,
      requested_documents_reminder_interval_days: row.requested_documents_reminder_interval_days || 3,
      requested_documents_last_reminder_date: row.requested_documents_last_reminder_date 
        ? row.requested_documents_last_reminder_date.toISOString() 
        : undefined,
      aportar_documentacion: this.safeParseJson(row.aportar_documentacion, []),
      requerimiento: this.safeParseJson(row.requerimiento, []),
      resolucion: this.safeParseJson(row.resolucion, []),
      justificante_presentacion: this.safeParseJson(row.justificante_presentacion, []),
      recurso_in_appeals_box: row.recurso_in_appeals_box === true || row.recurso_in_appeals_box === 't',
      application_date: row.application_date ? row.application_date.toISOString() : undefined,
      custom_reminder_date: row.custom_reminder_date ? row.custom_reminder_date.toISOString() : undefined,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    });
  }

  async updateClient(id: string, data: Partial<Client>): Promise<Client | null> {
    await this.ensureInitialized();
    const replacePayments = (data as any).replacePayments === true;
    if ((data as any).replacePayments !== undefined) {
      delete (data as any).replacePayments;
    }
    
    // Special handling for payment updates - merge payments array instead of replacing
    if (data.payment) {
      try {
        const existingClient = await this.getClient(id);
        if (existingClient && existingClient.payment) {
          const existingPayments = Array.isArray(existingClient.payment.payments) 
            ? existingClient.payment.payments 
            : [];
          const newPayments = Array.isArray(data.payment.payments) 
            ? data.payment.payments 
            : [];
          
          // Create a unique identifier for each payment
          const getPaymentId = (p: any) => {
            if (!p || typeof p !== 'object') return '';
            return `${p.date || ''}_${p.amount || 0}_${p.method || ''}${p.note ? '_' + p.note : ''}`;
          };
          const existingPaymentIds = new Set(existingPayments.map(getPaymentId));

          if (replacePayments) {
            data.payment.payments = newPayments;
          } else if (newPayments.length > 0) {
            // Check if new payments are actually new (not in existing)
            const trulyNewPayments = newPayments.filter(
              (p: any) => p && typeof p === 'object' && !existingPaymentIds.has(getPaymentId(p))
            );
            
            // If we have truly new payments and the new array is shorter, merge
            // This handles the case where frontend accidentally sends partial list
            if (trulyNewPayments.length > 0 && newPayments.length < existingPayments.length) {
              data.payment.payments = [...existingPayments, ...trulyNewPayments];
            } else if (trulyNewPayments.length === 0 && newPayments.length < existingPayments.length) {
              // New array is shorter but contains no new payments - likely a mistake, preserve existing
              data.payment.payments = existingPayments;
            }
            // Otherwise, use the provided payments array (frontend sent complete list)
          } else if (newPayments.length === 0 && existingPayments.length > 0) {
            // If no new payments provided, preserve existing payments
            data.payment.payments = existingPayments;
          }
          
          // Ensure paidAmount is calculated correctly from all payments
          const finalPayments = data.payment.payments || existingPayments;
          if (Array.isArray(finalPayments)) {
            const calculatedPaidAmount = sumPaidPaymentAmount(finalPayments);
            data.payment.paidAmount = replacePayments
              ? calculatedPaidAmount
              : Math.max(Number(data.payment.paidAmount) || 0, calculatedPaidAmount);
          }
          
          // Merge payment object to preserve other fields like totalFee
          data.payment = {
            ...existingClient.payment,
            ...data.payment,
            payments: finalPayments,
          };
        } else if (existingClient && !existingClient.payment) {
          // Client exists but has no payment object - create one
          if (!data.payment.payments || !Array.isArray(data.payment.payments)) {
            data.payment.payments = [];
          }
          if (!data.payment.paidAmount && Array.isArray(data.payment.payments)) {
            data.payment.paidAmount = sumPaidPaymentAmount(data.payment.payments);
          }
        }
      } catch (error: any) {
        // If there's an error getting existing client, log it but continue with the update
        // This prevents the update from failing completely
        console.error('Error merging payments in updateClient:', error.message || error);
        // Ensure payment structure is valid even if merge failed
        if (data.payment && !Array.isArray(data.payment.payments)) {
          data.payment.payments = [];
        }
      }
    }
    
    if (this.usePostgres && this.pool) {
      const updates: string[] = [];
      const values: any[] = [];
      let paramCount = 1;

      const fields: { [key: string]: any } = {
        first_name: data.first_name,
        last_name: data.last_name,
        file_name: data.file_name,
        parent_name: data.parent_name,
        email: data.email,
        phone: data.phone,
        case_template_id: data.case_template_id,
        case_type: data.case_type,
        details: data.details,
        required_documents: data.required_documents,
        reminder_interval_days: data.reminder_interval_days,
        administrative_silence_days: data.administrative_silence_days,
        payment: data.payment,
        submitted_to_immigration: data.submitted_to_immigration,
        application_date: data.application_date,
        custom_reminder_date: data.custom_reminder_date,
        notifications: data.notifications,
        additional_docs_required: data.additional_docs_required,
        notes: data.notes,
        additional_documents: data.additional_documents,
        requested_documents: (data as any).requested_documents,
        requested_documents_reminder_duration_days: (data as any).requested_documents_reminder_duration_days,
        requested_documents_reminder_interval_days: (data as any).requested_documents_reminder_interval_days,
        requested_documents_last_reminder_date: (data as any).requested_documents_last_reminder_date,
        aportar_documentacion: (data as any).aportar_documentacion,
        requerimiento: (data as any).requerimiento,
        resolucion: (data as any).resolucion,
        justificante_presentacion: (data as any).justificante_presentacion,
        recurso_in_appeals_box: (data as any).recurso_in_appeals_box,
      };

      for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) {
          updates.push(`${key} = $${paramCount++}`);
          if (['required_documents', 'payment', 'notifications', 'additional_documents', 'requested_documents', 'aportar_documentacion', 'requerimiento', 'resolucion', 'justificante_presentacion'].includes(key)) {
            values.push(JSON.stringify(value));
          } else {
            values.push(value);
          }
        }
      }

      updates.push(`updated_at = CURRENT_TIMESTAMP`);
      values.push(id);

      await this.pool.query(
        `UPDATE clients SET ${updates.join(', ')} WHERE id = $${paramCount}`,
        values
      );

      return this.getClient(id);
    }

    const client = this.clients.get(id);
    if (!client) return null;
    
    // Special handling for payment updates - merge payments array instead of replacing
    if (data.payment && client.payment) {
      const existingPayments = client.payment.payments || [];
      const newPayments = data.payment.payments || [];
      
      if (replacePayments) {
        data.payment.payments = newPayments;
        data.payment.paidAmount = sumPaidPaymentAmount(newPayments);
      } else if (newPayments.length > 0 && newPayments.length < existingPayments.length) {
        // Merge: keep existing payments and add new ones that don't exist
        const existingPaymentIds = new Set(
          existingPayments.map((p: any) => `${p.date}_${p.amount}_${p.method}`)
        );
        const uniqueNewPayments = newPayments.filter(
          (p: any) => !existingPaymentIds.has(`${p.date}_${p.amount}_${p.method}`)
        );
        data.payment.payments = [...existingPayments, ...uniqueNewPayments];
      } else if (newPayments.length === 0 && existingPayments.length > 0) {
        // If no new payments provided, preserve existing payments
        data.payment.payments = existingPayments;
      }
      
      // Ensure paidAmount is calculated correctly if not provided
      if (!replacePayments && data.payment.paidAmount === undefined && data.payment.payments) {
            data.payment.paidAmount = sumPaidPaymentAmount(data.payment.payments);
      }
      
      // Merge payment object to preserve other fields like totalFee
      data.payment = {
        ...client.payment,
        ...data.payment,
        payments: data.payment.payments || existingPayments,
      };
    }
    
    const updated = { ...client, ...data, updated_at: new Date().toISOString() };
    this.clients.set(id, updated);
    this.saveClients();
    return this.normalizeClientTextFields(updated);
  }

  async deleteClient(id: string): Promise<boolean> {
    await this.ensureInitialized();
    
    try {
      const client = await this.getClient(id);
      if (client) {
        // Delete associated files using the storage utility (handles both local and bucket)
        try {
          const { deleteFile } = await import('./storage.js');

          // Helper function to delete files from a document array
          const deleteFilesFromArray = async (docArray: any[]) => {
            if (!Array.isArray(docArray)) return;
            for (const doc of docArray) {
              if (doc && doc.fileUrl && typeof doc.fileUrl === 'string') {
                // Handle both /uploads/ format and any other valid file URL
                if (doc.fileUrl.startsWith('/uploads/')) {
                  try {
                    await deleteFile(doc.fileUrl);
                  } catch (error) {
                    console.error(`Error deleting file ${doc.fileUrl} for client ${id}:`, error);
                    // Continue deleting other files even if one fails
                  }
                } else {
                  console.warn(`Skipping file deletion for non-standard URL format: ${doc.fileUrl}`);
                }
              }
            }
          };

          // Delete files from all document arrays
          if (client.required_documents) {
            await deleteFilesFromArray(client.required_documents);
          }
          if (client.additional_documents) {
            await deleteFilesFromArray(client.additional_documents);
          }
          if (client.requested_documents) {
            await deleteFilesFromArray(client.requested_documents);
          }
          if (client.aportar_documentacion) {
            await deleteFilesFromArray(client.aportar_documentacion);
          }
          if (client.requerimiento) {
            await deleteFilesFromArray(client.requerimiento);
          }
          if (client.resolucion) {
            await deleteFilesFromArray(client.resolucion);
          }
          if (client.justificante_presentacion) {
            await deleteFilesFromArray(client.justificante_presentacion);
          }
        } catch (error) {
          console.error(`Error deleting client files for client ${id}:`, error);
          // Continue with client deletion even if file deletion fails
        }
      }

      // Delete from database
      if (this.usePostgres && this.pool) {
        try {
          const result = await this.pool.query('DELETE FROM clients WHERE id = $1', [id]);
          const deleted = (result.rowCount ?? 0) > 0;
          if (!deleted) {
            console.warn(`Client ${id} not found in database for deletion`);
          }
          return deleted;
        } catch (error) {
          console.error(`Database error deleting client ${id}:`, error);
          throw error; // Re-throw to be caught by the route handler
        }
      }

      // Delete from in-memory storage
      const deleted = this.clients.delete(id);
      if (deleted) {
        this.saveClients();
      } else {
        console.warn(`Client ${id} not found in memory storage for deletion`);
      }
      return deleted;
    } catch (error) {
      console.error(`Error in deleteClient for client ${id}:`, error);
      throw error; // Re-throw to be caught by the route handler
    }
  }

  // User management methods
  async insertUser(data: Omit<User, 'id' | 'created_at' | 'updated_at'>): Promise<User> {
    await this.ensureInitialized();
    const id = `user_${++this.userCounter}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();
    const user: User = {
      ...data,
      id,
      created_at: now,
      updated_at: now,
    };

    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO users (id, firebase_uid, email, name, role, active, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          user.id,
          user.firebase_uid,
          user.email,
          user.name || null,
          user.role,
          user.active,
          user.created_by || null,
          user.created_at,
          user.updated_at,
        ]
      );
      return user;
    }

    this.users.set(id, user);
    this.saveUsers();
    return user;
  }

  async getUsers(): Promise<User[]> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM users ORDER BY created_at DESC');
      return result.rows.map((row: any) => ({
        id: row.id,
        firebase_uid: row.firebase_uid,
        email: row.email,
        name: row.name || undefined,
        role: row.role,
        active: row.active,
        created_by: row.created_by || undefined,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      }));
    }
    return Array.from(this.users.values());
  }

  async getUser(id: string): Promise<User | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
      if (result.rows.length === 0) return null;
      const row = result.rows[0];
      return {
        id: row.id,
        firebase_uid: row.firebase_uid,
        email: row.email,
        name: row.name || undefined,
        role: row.role,
        active: row.active,
        created_by: row.created_by || undefined,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      };
    }
    return this.users.get(id) || null;
  }

  async getUserByFirebaseUid(firebaseUid: string): Promise<User | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM users WHERE firebase_uid = $1', [firebaseUid]);
      if (result.rows.length === 0) return null;
      const row = result.rows[0];
      return {
        id: row.id,
        firebase_uid: row.firebase_uid,
        email: row.email,
        name: row.name || undefined,
        role: row.role,
        active: row.active,
        created_by: row.created_by || undefined,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      };
    }
    return Array.from(this.users.values()).find(u => u.firebase_uid === firebaseUid) || null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM users WHERE email = $1', [email]);
      if (result.rows.length === 0) return null;
      const row = result.rows[0];
      return {
        id: row.id,
        firebase_uid: row.firebase_uid,
        email: row.email,
        name: row.name || undefined,
        role: row.role,
        active: row.active,
        created_by: row.created_by || undefined,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      };
    }
    return Array.from(this.users.values()).find(u => u.email === email) || null;
  }

  async updateUser(id: string, data: Partial<User>): Promise<User | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const updates: string[] = [];
      const values: any[] = [];
      let paramCount = 0;

      if (data.email !== undefined) {
        paramCount++;
        updates.push(`email = $${paramCount}`);
        values.push(data.email);
      }
      if (data.name !== undefined) {
        paramCount++;
        updates.push(`name = $${paramCount}`);
        values.push(data.name || null);
      }
      if (data.role !== undefined) {
        paramCount++;
        updates.push(`role = $${paramCount}`);
        values.push(data.role);
      }
      if (data.active !== undefined) {
        paramCount++;
        updates.push(`active = $${paramCount}`);
        values.push(data.active);
      }
      if (data.firebase_uid !== undefined) {
        paramCount++;
        updates.push(`firebase_uid = $${paramCount}`);
        values.push(data.firebase_uid);
      }

      if (updates.length === 0) {
        return this.getUser(id);
      }

      paramCount++;
      updates.push(`updated_at = CURRENT_TIMESTAMP`);
      values.push(id);

      await this.pool.query(
        `UPDATE users SET ${updates.join(', ')} WHERE id = $${paramCount}`,
        values
      );

      return this.getUser(id);
    }

    const user = this.users.get(id);
    if (!user) return null;
    const updated = { ...user, ...data, updated_at: new Date().toISOString() };
    this.users.set(id, updated);
    this.saveUsers();
    return updated;
  }

  async deleteUser(id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('DELETE FROM users WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    }
    const deleted = this.users.delete(id);
    if (deleted) {
      this.saveUsers();
    }
    return deleted;
  }

  // Settings methods
  async getSetting(key: string): Promise<string | null> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT value FROM settings WHERE key = $1', [key]);
      if (result.rows.length === 0) return null;
      return result.rows[0].value;
    }
    // For file-based storage, we'll use a simple JSON file
    const settingsFile = join(this.dataDir, 'settings.json');
    if (!existsSync(settingsFile)) return null;
    try {
      const settings = JSON.parse(readFileSync(settingsFile, 'utf-8'));
      return settings[key] || null;
    } catch {
      return null;
    }
  }

  async setSetting(key: string, value: string, updatedBy?: string): Promise<void> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO settings (key, value, updated_by, updated_at) 
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
         ON CONFLICT (key) 
         DO UPDATE SET value = $2, updated_by = $3, updated_at = CURRENT_TIMESTAMP`,
        [key, value, updatedBy || null]
      );
    } else {
      // For file-based storage
      const settingsFile = join(this.dataDir, 'settings.json');
      let settings: Record<string, string> = {};
      if (existsSync(settingsFile)) {
        try {
          settings = JSON.parse(readFileSync(settingsFile, 'utf-8'));
        } catch {
          settings = {};
        }
      }
      settings[key] = value;
      writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
    }
  }

  async getTeamMembers(): Promise<string[]> {
    const raw = await this.getSetting(TEAM_MEMBERS_SETTINGS_KEY);
    return parseTeamMembersSetting(raw);
  }

  async setTeamMembers(members: string[]): Promise<void> {
    await this.setSetting(TEAM_MEMBERS_SETTINGS_KEY, JSON.stringify(members));
  }

  async clearTemplateAssignmentsForMember(member: string): Promise<void> {
    await this.ensureInitialized();
    const normalized = member.trim().toUpperCase();
    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `UPDATE case_templates SET assigned_team_member = NULL, updated_at = CURRENT_TIMESTAMP WHERE assigned_team_member = $1`,
        [normalized]
      );
      return;
    }
    let changed = false;
    for (const [id, template] of this.templates.entries()) {
      if (template.assigned_team_member?.toUpperCase() === normalized) {
        this.templates.set(id, {
          ...template,
          assigned_team_member: undefined,
          updated_at: new Date().toISOString(),
        });
        changed = true;
      }
    }
    if (changed) this.saveTemplates();
  }

  async clearReminderAssignmentsForMember(member: string): Promise<void> {
    await this.ensureInitialized();
    const normalized = member.trim().toUpperCase();
    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `UPDATE reminders SET team_member = NULL, updated_at = CURRENT_TIMESTAMP WHERE team_member = $1`,
        [normalized]
      );
      return;
    }
    const remindersFile = join(this.dataDir, 'reminders.json');
    if (!existsSync(remindersFile)) return;
    try {
      const reminders = JSON.parse(readFileSync(remindersFile, 'utf-8'));
      let changed = false;
      const updated = reminders.map((reminder: any) => {
        if (String(reminder.team_member || '').toUpperCase() !== normalized) return reminder;
        changed = true;
        return { ...reminder, team_member: null, updated_at: new Date().toISOString() };
      });
      if (changed) {
        writeFileSync(remindersFile, JSON.stringify(updated, null, 2), 'utf-8');
      }
    } catch {
      // ignore
    }
  }

  // Reminders methods
  async insertReminder(reminder: {
    client_id?: string;
    client_name: string;
    client_surname: string;
    phone?: string;
    reminder_date: string;
    notes?: string;
    reminder_type?: string;
    team_member?: string | null;
    done?: boolean;
    archived?: boolean;
  }): Promise<any> {
    await this.ensureInitialized();
    const id = `reminder_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();
    const done = !!reminder.done;
    const archived = !!reminder.archived;

    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO reminders (id, client_id, client_name, client_surname, phone, reminder_date, notes, reminder_type, team_member, done, archived, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id,
          reminder.client_id || null,
          reminder.client_name,
          reminder.client_surname,
          reminder.phone || null,
          reminder.reminder_date,
          reminder.notes || null,
          reminder.reminder_type || null,
          reminder.team_member || null,
          done,
          archived,
          now,
          now,
        ]
      );
    } else {
      // File-based storage
      const remindersFile = join(this.dataDir, 'reminders.json');
      let reminders: any[] = [];
      if (existsSync(remindersFile)) {
        try {
          reminders = JSON.parse(readFileSync(remindersFile, 'utf-8'));
        } catch {
          reminders = [];
        }
      }
      const newReminder = {
        id,
        ...reminder,
        done,
        archived,
        created_at: now,
        updated_at: now,
      };
      reminders.push(newReminder);
      writeFileSync(remindersFile, JSON.stringify(reminders, null, 2), 'utf-8');
    }

    return {
      id,
      ...reminder,
      done,
      archived,
      created_at: now,
      updated_at: now,
    };
  }

  async getReminders(): Promise<any[]> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('SELECT * FROM reminders ORDER BY reminder_date ASC');
      return result.rows;
    } else {
      const remindersFile = join(this.dataDir, 'reminders.json');
      if (!existsSync(remindersFile)) return [];
      try {
        return JSON.parse(readFileSync(remindersFile, 'utf-8'));
      } catch {
        return [];
      }
    }
  }

  async updateReminder(id: string, reminder: {
    client_id?: string;
    client_name?: string;
    client_surname?: string;
    phone?: string;
    reminder_date?: string;
    notes?: string;
    reminder_type?: string;
    team_member?: string | null;
    done?: boolean;
    archived?: boolean;
  }): Promise<boolean> {
    await this.ensureInitialized();
    const now = new Date().toISOString();

    if (this.usePostgres && this.pool) {
      const updates: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (reminder.client_id !== undefined) {
        updates.push(`client_id = $${paramIndex++}`);
        values.push(reminder.client_id);
      }
      if (reminder.client_name !== undefined) {
        updates.push(`client_name = $${paramIndex++}`);
        values.push(reminder.client_name);
      }
      if (reminder.client_surname !== undefined) {
        updates.push(`client_surname = $${paramIndex++}`);
        values.push(reminder.client_surname);
      }
      if (reminder.phone !== undefined) {
        updates.push(`phone = $${paramIndex++}`);
        values.push(reminder.phone || null);
      }
      if (reminder.reminder_date !== undefined) {
        updates.push(`reminder_date = $${paramIndex++}`);
        values.push(reminder.reminder_date);
      }
      if (reminder.notes !== undefined) {
        updates.push(`notes = $${paramIndex++}`);
        values.push(reminder.notes || null);
      }
      if (reminder.reminder_type !== undefined) {
        updates.push(`reminder_type = $${paramIndex++}`);
        values.push(reminder.reminder_type || null);
      }
      if (reminder.team_member !== undefined) {
        updates.push(`team_member = $${paramIndex++}`);
        values.push(reminder.team_member || null);
      }
      if (reminder.done !== undefined) {
        updates.push(`done = $${paramIndex++}`);
        values.push(!!reminder.done);
      }
      if (reminder.archived !== undefined) {
        updates.push(`archived = $${paramIndex++}`);
        values.push(!!reminder.archived);
      }

      updates.push(`updated_at = $${paramIndex++}`);
      values.push(now);
      values.push(id);

      if (updates.length === 1) return false; // Only updated_at

      const query = `UPDATE reminders SET ${updates.join(', ')} WHERE id = $${paramIndex}`;
      const result = await this.pool.query(query, values);
      return (result.rowCount ?? 0) > 0;
    } else {
      const remindersFile = join(this.dataDir, 'reminders.json');
      if (!existsSync(remindersFile)) return false;
      try {
        const reminders = JSON.parse(readFileSync(remindersFile, 'utf-8'));
        const index = reminders.findIndex((r: any) => r.id === id);
        if (index === -1) return false;
        reminders[index] = {
          ...reminders[index],
          ...reminder,
          ...(reminder.done !== undefined ? { done: !!reminder.done } : {}),
          ...(reminder.archived !== undefined ? { archived: !!reminder.archived } : {}),
          updated_at: now,
        };
        writeFileSync(remindersFile, JSON.stringify(reminders, null, 2), 'utf-8');
        return true;
      } catch {
        return false;
      }
    }
  }

  async deleteReminder(id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('DELETE FROM reminders WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    } else {
      const remindersFile = join(this.dataDir, 'reminders.json');
      if (!existsSync(remindersFile)) return false;
      try {
        const reminders = JSON.parse(readFileSync(remindersFile, 'utf-8'));
        const filtered = reminders.filter((r: any) => r.id !== id);
        if (filtered.length === reminders.length) return false;
        writeFileSync(remindersFile, JSON.stringify(filtered, null, 2), 'utf-8');
        return true;
      } catch {
        return false;
      }
    }
  }

  // Team tasks (TEAMS TO DO dashboard)
  async getTeamTasks(): Promise<any[]> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query(
        'SELECT id, team_member, title, notes, done, archived, deadline, created_at, updated_at FROM team_tasks ORDER BY created_at DESC'
      );
      return result.rows;
    }
    const teamTasksFile = join(this.dataDir, 'team_tasks.json');
    if (!existsSync(teamTasksFile)) return [];
    try {
      const list = JSON.parse(readFileSync(teamTasksFile, 'utf-8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async insertTeamTask(task: {
    team_member: string;
    title: string;
    notes?: string;
    deadline?: string | null;
  }): Promise<any> {
    await this.ensureInitialized();
    const id = `teamtask_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = new Date().toISOString();
    const notes = task.notes?.trim() || null;
    const deadline = task.deadline ? new Date(task.deadline).toISOString() : null;

    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO team_tasks (id, team_member, title, notes, done, archived, deadline, created_at, updated_at)
         VALUES ($1, $2, $3, $4, false, false, $5, $6, $6)`,
        [id, task.team_member, task.title.trim(), notes, deadline, now]
      );
    } else {
      const teamTasksFile = join(this.dataDir, 'team_tasks.json');
      let list: any[] = [];
      if (existsSync(teamTasksFile)) {
        try {
          list = JSON.parse(readFileSync(teamTasksFile, 'utf-8'));
          if (!Array.isArray(list)) list = [];
        } catch {
          list = [];
        }
      }
      const row = {
        id,
        team_member: task.team_member,
        title: task.title.trim(),
        notes,
        done: false,
        archived: false,
        deadline,
        created_at: now,
        updated_at: now,
      };
      list.push(row);
      writeFileSync(teamTasksFile, JSON.stringify(list, null, 2), 'utf-8');
    }

    return {
      id,
      team_member: task.team_member,
      title: task.title.trim(),
      notes,
      done: false,
      archived: false,
      deadline,
      created_at: now,
      updated_at: now,
    };
  }

  async updateTeamTask(
    id: string,
    patch: {
      title?: string;
      notes?: string | null;
      done?: boolean;
      archived?: boolean;
      deadline?: string | null;
    }
  ): Promise<any | null> {
    await this.ensureInitialized();
    const now = new Date().toISOString();

    if (this.usePostgres && this.pool) {
      const updates: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (patch.title !== undefined) {
        updates.push(`title = $${paramIndex++}`);
        values.push(patch.title.trim());
      }
      if (patch.notes !== undefined) {
        updates.push(`notes = $${paramIndex++}`);
        values.push(patch.notes === null || patch.notes === '' ? null : String(patch.notes));
      }
      if (patch.done !== undefined) {
        updates.push(`done = $${paramIndex++}`);
        values.push(!!patch.done);
      }
      if (patch.archived !== undefined) {
        updates.push(`archived = $${paramIndex++}`);
        values.push(!!patch.archived);
      }
      if (patch.deadline !== undefined) {
        updates.push(`deadline = $${paramIndex++}`);
        values.push(patch.deadline ? new Date(patch.deadline).toISOString() : null);
      }

      if (updates.length === 0) return null;

      updates.push(`updated_at = $${paramIndex++}`);
      values.push(now);
      values.push(id);

      const query = `UPDATE team_tasks SET ${updates.join(', ')} WHERE id = $${paramIndex} RETURNING id, team_member, title, notes, done, archived, deadline, created_at, updated_at`;
      const result = await this.pool.query(query, values);
      if (result.rows.length === 0) return null;
      return result.rows[0];
    }

    const teamTasksFile = join(this.dataDir, 'team_tasks.json');
    if (!existsSync(teamTasksFile)) return null;
    try {
      const list: any[] = JSON.parse(readFileSync(teamTasksFile, 'utf-8'));
      const index = list.findIndex((r) => r.id === id);
      if (index === -1) return null;
      const row = { ...list[index] };
      if (patch.title !== undefined) row.title = patch.title.trim();
      if (patch.notes !== undefined) row.notes = patch.notes === null || patch.notes === '' ? null : String(patch.notes);
      if (patch.done !== undefined) row.done = !!patch.done;
      if (patch.archived !== undefined) row.archived = !!patch.archived;
      if (patch.deadline !== undefined) {
        row.deadline = patch.deadline ? new Date(patch.deadline).toISOString() : null;
      }
      row.updated_at = now;
      list[index] = row;
      writeFileSync(teamTasksFile, JSON.stringify(list, null, 2), 'utf-8');
      return row;
    } catch {
      return null;
    }
  }

  async deleteTeamTask(id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('DELETE FROM team_tasks WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    }
    const teamTasksFile = join(this.dataDir, 'team_tasks.json');
    if (!existsSync(teamTasksFile)) return false;
    try {
      const list: any[] = JSON.parse(readFileSync(teamTasksFile, 'utf-8'));
      const filtered = list.filter((r) => r.id !== id);
      if (filtered.length === list.length) return false;
      writeFileSync(teamTasksFile, JSON.stringify(filtered, null, 2), 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  private mapAppointmentRow(row: any) {
    return {
      id: row.id,
      title: row.title,
      client_name: row.client_name,
      client_surname: row.client_surname ?? undefined,
      phone: row.phone ?? undefined,
      email: row.email ?? undefined,
      appointment_date: row.appointment_date instanceof Date
        ? row.appointment_date.toISOString()
        : new Date(row.appointment_date).toISOString(),
      duration_minutes: row.duration_minutes ?? 30,
      color: row.color || 'blue',
      notes: row.notes ?? undefined,
      source: row.source || 'manual',
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    };
  }

  async insertAppointment(appointment: {
    title: string;
    client_name: string;
    client_surname?: string;
    phone?: string;
    email?: string;
    appointment_date: string;
    duration_minutes?: number;
    color?: string;
    notes?: string;
    source?: string;
  }): Promise<any> {
    await this.ensureInitialized();
    const id = `appointment_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();
    const duration = appointment.duration_minutes ?? 30;
    const color = appointment.color || 'blue';
    const source = appointment.source || 'manual';

    if (this.usePostgres && this.pool) {
      await this.pool.query(
        `INSERT INTO appointments (id, title, client_name, client_surname, phone, email, appointment_date, duration_minutes, color, notes, source, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id,
          appointment.title,
          appointment.client_name,
          appointment.client_surname || null,
          appointment.phone || null,
          appointment.email || null,
          appointment.appointment_date,
          duration,
          color,
          appointment.notes || null,
          source,
          now,
          now,
        ]
      );
    } else {
      const appointmentsFile = join(this.dataDir, 'appointments.json');
      let list: any[] = [];
      if (existsSync(appointmentsFile)) {
        try {
          list = JSON.parse(readFileSync(appointmentsFile, 'utf-8'));
        } catch {
          list = [];
        }
      }
      const row = {
        id,
        ...appointment,
        duration_minutes: duration,
        color,
        source,
        created_at: now,
        updated_at: now,
      };
      list.push(row);
      writeFileSync(appointmentsFile, JSON.stringify(list, null, 2), 'utf-8');
    }

    return {
      id,
      ...appointment,
      duration_minutes: duration,
      color,
      source,
      created_at: now,
      updated_at: now,
    };
  }

  async getAppointments(filters?: { from?: string; to?: string }): Promise<any[]> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      let query = 'SELECT * FROM appointments';
      const values: string[] = [];
      const clauses: string[] = [];
      if (filters?.from) {
        values.push(filters.from);
        clauses.push(`appointment_date >= $${values.length}`);
      }
      if (filters?.to) {
        values.push(filters.to);
        clauses.push(`appointment_date <= $${values.length}`);
      }
      if (clauses.length) query += ` WHERE ${clauses.join(' AND ')}`;
      query += ' ORDER BY appointment_date ASC';
      const result = await this.pool.query(query, values);
      return result.rows.map((row) => this.mapAppointmentRow(row));
    }

    const appointmentsFile = join(this.dataDir, 'appointments.json');
    if (!existsSync(appointmentsFile)) return [];
    try {
      let list: any[] = JSON.parse(readFileSync(appointmentsFile, 'utf-8'));
      if (filters?.from) {
        const fromMs = new Date(filters.from).getTime();
        list = list.filter((a) => new Date(a.appointment_date).getTime() >= fromMs);
      }
      if (filters?.to) {
        const toMs = new Date(filters.to).getTime();
        list = list.filter((a) => new Date(a.appointment_date).getTime() <= toMs);
      }
      return list.sort(
        (a, b) => new Date(a.appointment_date).getTime() - new Date(b.appointment_date).getTime()
      );
    } catch {
      return [];
    }
  }

  async updateAppointment(
    id: string,
    patch: {
      title?: string;
      client_name?: string;
      client_surname?: string;
      phone?: string;
      email?: string;
      appointment_date?: string;
      duration_minutes?: number;
      color?: string;
      notes?: string;
    }
  ): Promise<any | null> {
    await this.ensureInitialized();
    const now = new Date().toISOString();

    if (this.usePostgres && this.pool) {
      const updates: string[] = ['updated_at = $1'];
      const values: any[] = [now];
      let paramIndex = 2;

      const fields: Array<[keyof typeof patch, string]> = [
        ['title', 'title'],
        ['client_name', 'client_name'],
        ['client_surname', 'client_surname'],
        ['phone', 'phone'],
        ['email', 'email'],
        ['appointment_date', 'appointment_date'],
        ['duration_minutes', 'duration_minutes'],
        ['color', 'color'],
        ['notes', 'notes'],
      ];

      for (const [key, column] of fields) {
        if (patch[key] !== undefined) {
          updates.push(`${column} = $${paramIndex++}`);
          const val = patch[key];
          values.push(key === 'client_surname' || key === 'phone' || key === 'email' || key === 'notes'
            ? val || null
            : val);
        }
      }

      values.push(id);
      const query = `UPDATE appointments SET ${updates.join(', ')} WHERE id = $${paramIndex} RETURNING *`;
      const result = await this.pool.query(query, values);
      if (!result.rows.length) return null;
      return this.mapAppointmentRow(result.rows[0]);
    }

    const appointmentsFile = join(this.dataDir, 'appointments.json');
    if (!existsSync(appointmentsFile)) return null;
    try {
      const list: any[] = JSON.parse(readFileSync(appointmentsFile, 'utf-8'));
      const index = list.findIndex((a) => a.id === id);
      if (index === -1) return null;
      list[index] = { ...list[index], ...patch, updated_at: now };
      writeFileSync(appointmentsFile, JSON.stringify(list, null, 2), 'utf-8');
      return list[index];
    } catch {
      return null;
    }
  }

  async deleteAppointment(id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (this.usePostgres && this.pool) {
      const result = await this.pool.query('DELETE FROM appointments WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    }
    const appointmentsFile = join(this.dataDir, 'appointments.json');
    if (!existsSync(appointmentsFile)) return false;
    try {
      const list: any[] = JSON.parse(readFileSync(appointmentsFile, 'utf-8'));
      const filtered = list.filter((a) => a.id !== id);
      if (filtered.length === list.length) return false;
      writeFileSync(appointmentsFile, JSON.stringify(filtered, null, 2), 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    if (this.pool) {
      await this.pool.end();
    }
  }
}

export const db = new DatabaseAdapter();

