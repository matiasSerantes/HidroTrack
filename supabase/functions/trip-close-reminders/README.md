# Recordatorios de cierre

Desplegar `index.ts` como `trip-close-reminders`. Usa la misma configuracion de proyecto que visit-reminders: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, WEB_PUSH_PUBLIC_KEY, WEB_PUSH_PRIVATE_KEY y VISIT_REMINDER_CRON_SECRET. No guardar valores en Git.

El gateway JWT queda desactivado porque el propio handler exige POST y el Bearer secreto del cron antes de acceder a la cola. Sin ese secreto responde 401. Las RPC de cola solo permiten service_role. El cron obtiene el secreto existente de Vault; no enviarlo desde el navegador.

Ventanas en Argentina: 23:00 del dia de reparto y 08:00,12:00,16:00,20:00 de los dias siguientes. Cada ventana dura una hora, un mensaje por dispositivo/reparto/horario, maximo tres intentos y validacion de estado justo antes de enviar. TTL cinco minutos y worker descarta mensajes fuera de ventana o de otra sesion.

Activar trip_close_push_config solo despues de publicar el worker y el frontend; la migracion 20261231233947 refleja esa activacion comprobada. No ejecutar la cola en produccion con endpoints ficticios ni reclamar trabajos reales como prueba. Verificar en SQL local y con autorizacion del titular si se prueba un telefono real.
