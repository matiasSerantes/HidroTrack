# Prevencion de saturacion de la API

Revision del 02/12/2026: HidroTrack no emite explicitamente SQLSTATE 40001/40P01 en sus migraciones. Las 238 funciones public/private del proyecto compartido tampoco los contienen tras la reparacion de FleteRuta. El control de salud remoto termino sin incidencias. No se modificaron datos ni funciones de HidroTrack.

## Regla para cambios futuros

40001 (serializacion) y 40P01 (deadlock) estan reservados a errores transitorios del motor. No emitirlos para conflictos de version, permisos o validaciones comerciales. Usar PT409 para un conflicto esperado; tratarlo como conflicto que requiere actualizar el estado, sin reintentar automaticamente la misma escritura.

PostgREST 14 puede repetir indefinidamente errores 40001 de negocio y agotar las conexiones, afectando todas las aplicaciones del proyecto. Fuente: [incidente y solucion oficial de Supabase](https://supabase.com/kb/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b).

`npm test` ejecuta primero el control de migraciones; CI tambien lo ejecuta. Para verificar solo esta regla: `node --test tools/check-api-errors-checks.mjs` y `node tools/check-api-errors.mjs`. Revisa asignaciones literales de ERRCODE y SQLSTATE, no SQL generado dinamicamente ni funciones remotas ajenas al repositorio. No sustituye revision SQL ni pruebas de permisos y concurrencia.

Antes y despues de una migracion remota, ejecutar `tools/audit-api-errors.sql` por MCP autenticado y consultar salud/logs. Esperar cero filas; investigar hallazgos antes de emitir llamadas de prueba. No ejecutar escrituras reales como prueba de disponibilidad.

## Si reaparece PGRST003 o una espera generalizada

1. Revisar salud y registros `postgrest_logs`; distinguir falta de conexiones de problemas de credenciales o red.
2. Inspeccionar `pg_stat_activity` con rol, consulta, edad y bloqueadores. Identificar la funcion y el PID exactos; no terminar sesiones de forma masiva.
3. Corregir primero el codigo de error mediante una migracion comprobada. Luego terminar exclusivamente los backends confirmados en bucle, si siguen activos, como indica Supabase. Puede interrumpir solicitudes en curso; no reiniciar toda la base por defecto.
4. Verificar respuesta rapida de API, ausencia de bucles y control de salud. Confirmar por separado ingreso real y guardado del usuario, conservando copias locales pendientes.

Las apps comparten API: el control de HidroTrack no valida los despliegues de FleteRuta ni los cambios hechos desde otro repositorio. FleteRuta cuenta con prueba de conflicto PT409 en PostgreSQL local y en el Worker. Mantener esas pruebas y auditar el proyecto compartido despues de cambios de cualquiera de las apps.

No se configuro monitoreo periodico ni alertas externas. La salud observada es puntual. Como siguiente medida operativa, evaluar alertas de disponibilidad y la actualizacion administrada de PostgREST cuando Supabase la ofrezca; no cambiar versiones ni planes sin revisar compatibilidad y alcance.
