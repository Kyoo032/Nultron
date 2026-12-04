ALTER TABLE tenant_usage ADD COLUMN gateway_key_scope text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tenant_usage_desk_at_idx
  ON tenant_usage (tenant_id, organization_id, workspace_id, at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tenant_usage_gateway_key_at_idx
  ON tenant_usage (tenant_id, organization_id, gateway_key_scope, at);
