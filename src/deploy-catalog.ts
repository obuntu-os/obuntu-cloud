// What can be started with one click. Every image is fully qualified and pinned to a major version.
// `{{secret}}` makes a random password once, when the resource is created. `{{domain}}` and `{{url}}` are the
// resource's first web address. In a service, containers reach each other as <slug>-<container name>.
export interface CatalogContainer {
  name: string; image: string; port?: number; main?: boolean;
  env?: Record<string, string>; volumes?: { name: string; path: string }[]; command?: string[];
}
export interface Engine {
  id: string; label: string; about: string; image: string; port: number; volume: string;
  versions: { id: string; image: string }[];
  env: Record<string, string>; url: string; command?: string[];
}
export interface Template {
  id: string; label: string; about: string; group: string; https?: boolean;
  vars?: Record<string, string>; containers: CatalogContainer[];
}

export const ENGINES: Engine[] = [
  { id: "postgres", label: "PostgreSQL", about: "The dependable default for most apps", port: 5432, volume: "/var/lib/postgresql/data", image: "docker.io/library/postgres:17-alpine",
    versions: [{ id: "17", image: "docker.io/library/postgres:17-alpine" }, { id: "16", image: "docker.io/library/postgres:16-alpine" }],
    env: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "{{secret}}", POSTGRES_DB: "app" }, url: "postgres://app:{POSTGRES_PASSWORD}@{host}:5432/app" },
  { id: "mariadb", label: "MariaDB", about: "For WordPress and other MySQL apps", port: 3306, volume: "/var/lib/mysql", image: "docker.io/library/mariadb:11",
    versions: [{ id: "11", image: "docker.io/library/mariadb:11" }],
    env: { MARIADB_USER: "app", MARIADB_PASSWORD: "{{secret}}", MARIADB_DATABASE: "app", MARIADB_ROOT_PASSWORD: "{{secret}}" }, url: "mysql://app:{MARIADB_PASSWORD}@{host}:3306/app" },
  { id: "valkey", label: "Valkey (Redis)", about: "Fast cache and queues, works with every Redis client", port: 6379, volume: "/data", image: "docker.io/valkey/valkey:8-alpine",
    versions: [{ id: "8", image: "docker.io/valkey/valkey:8-alpine" }],
    env: { VALKEY_PASSWORD: "{{secret}}" }, url: "redis://:{VALKEY_PASSWORD}@{host}:6379/0",
    command: ["sh", "-c", 'exec valkey-server --appendonly yes --requirepass "$VALKEY_PASSWORD"'] },
  { id: "mongodb", label: "MongoDB", about: "Document database", port: 27017, volume: "/data/db", image: "docker.io/library/mongo:7",
    versions: [{ id: "7", image: "docker.io/library/mongo:7" }],
    env: { MONGO_INITDB_ROOT_USERNAME: "app", MONGO_INITDB_ROOT_PASSWORD: "{{secret}}" }, url: "mongodb://app:{MONGO_INITDB_ROOT_PASSWORD}@{host}:27017/app?authSource=admin" },
];

export const TEMPLATES: Template[] = [
  { id: "uptime-kuma", label: "Uptime Kuma", about: "Watches your sites and tells you when one is down", group: "Monitoring",
    containers: [{ name: "web", main: true, image: "docker.io/louislam/uptime-kuma:1", port: 3001, volumes: [{ name: "data", path: "/app/data" }] }] },
  { id: "grafana", label: "Grafana", about: "Dashboards for your measurements", group: "Monitoring",
    vars: { GF_SECURITY_ADMIN_USER: "admin", GF_SECURITY_ADMIN_PASSWORD: "{{secret}}" },
    containers: [{ name: "web", main: true, image: "docker.io/grafana/grafana:11.6.0", port: 3000, volumes: [{ name: "data", path: "/var/lib/grafana" }] }] },
  { id: "wordpress", label: "WordPress", about: "Website or blog, with its own database", group: "Websites",
    vars: { WORDPRESS_DB_PASSWORD: "{{secret}}" },
    containers: [
      { name: "db", image: "docker.io/library/mariadb:11", port: 3306, env: { MARIADB_DATABASE: "wordpress", MARIADB_USER: "wordpress", MARIADB_PASSWORD: "{WORDPRESS_DB_PASSWORD}", MARIADB_RANDOM_ROOT_PASSWORD: "1" }, volumes: [{ name: "db", path: "/var/lib/mysql" }] },
      { name: "web", main: true, image: "docker.io/library/wordpress:6-apache", port: 80, env: { WORDPRESS_DB_HOST: "{host}-db", WORDPRESS_DB_NAME: "wordpress", WORDPRESS_DB_USER: "wordpress" }, volumes: [{ name: "site", path: "/var/www/html" }] }] },
  { id: "umami", label: "Umami", about: "Visitor statistics without cookies", group: "Websites",
    vars: { APP_SECRET: "{{secret}}", DB_PASSWORD: "{{secret}}" },
    containers: [
      { name: "db", image: "docker.io/library/postgres:17-alpine", port: 5432, env: { POSTGRES_USER: "umami", POSTGRES_DB: "umami", POSTGRES_PASSWORD: "{DB_PASSWORD}" }, volumes: [{ name: "db", path: "/var/lib/postgresql/data" }] },
      { name: "web", main: true, image: "ghcr.io/umami-software/umami:postgresql-latest", port: 3000, env: { DATABASE_URL: "postgresql://umami:{DB_PASSWORD}@{host}-db:5432/umami" } }] },
  { id: "n8n", label: "n8n", about: "Connects apps and automates steps between them", group: "Automation",
    vars: { N8N_ENCRYPTION_KEY: "{{secret}}", WEBHOOK_URL: "{{url}}", N8N_SECURE_COOKIE: "false" },
    containers: [{ name: "web", main: true, image: "docker.io/n8nio/n8n:1", port: 5678, volumes: [{ name: "data", path: "/home/node/.n8n" }] }] },
  { id: "forgejo", label: "Forgejo", about: "Your own Git server", group: "Development",
    vars: { FORGEJO__server__ROOT_URL: "{{url}}", FORGEJO__server__DOMAIN: "{{domain}}" },
    containers: [{ name: "web", main: true, image: "codeberg.org/forgejo/forgejo:11", port: 3000, volumes: [{ name: "data", path: "/data" }] }] },
  { id: "vaultwarden", label: "Vaultwarden", about: "Password manager for Bitwarden apps. Needs HTTPS", group: "Productivity", https: true,
    vars: { DOMAIN: "{{url}}", SIGNUPS_ALLOWED: "true" },
    containers: [{ name: "web", main: true, image: "docker.io/vaultwarden/server:1.34.3", port: 80, volumes: [{ name: "data", path: "/data" }] }] },
  { id: "memos", label: "Memos", about: "Quick notes, in your own hands", group: "Productivity",
    containers: [{ name: "web", main: true, image: "docker.io/neosmemo/memos:stable", port: 5230, volumes: [{ name: "data", path: "/var/opt/memos" }] }] },
];
