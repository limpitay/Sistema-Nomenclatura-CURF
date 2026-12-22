-- Migración: la baja libera el código y el número del hostname.
-- Seguro de correr más de una vez. Aplicar ANTES de desplegar el backend nuevo.
--   docker compose exec -T postgres psql -U <DB_USER> -d <DB_NAME> < docker/db/migrations/2026-12-baja-libera-numero.sql
BEGIN;

ALTER TABLE nomenclatures ADD COLUMN IF NOT EXISTS baja_at TIMESTAMP NULL;

UPDATE nomenclatures n SET baja_at = COALESCE(n.updated_at, CURRENT_TIMESTAMP)
  FROM nomenclature_states s
 WHERE s.id = n.state_id AND s.state = 'decommissioned' AND n.baja_at IS NULL;

ALTER TABLE nomenclatures DROP CONSTRAINT IF EXISTS nomenclatures_generated_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_nomenclatures_codigo_activo
  ON nomenclatures (generated_code) WHERE baja_at IS NULL;

COMMIT;
