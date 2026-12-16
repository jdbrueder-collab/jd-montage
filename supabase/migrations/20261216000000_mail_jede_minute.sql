-- Mails fast sofort in der App: jede Minute fragt die Server-Funktion kurz, ob sich im Postfach etwas geändert hat.
-- Nur dann werden Mails abgeholt und zugeordnet. Der 15-Minuten-Lauf bleibt als Sicherheitsnetz.
select cron.unschedule(jobid) from cron.job where jobname = 'jd-mail-schnell';
select cron.schedule('jd-mail-schnell', '* * * * *', $job$
  select net.http_post(
    url := 'https://glxnvjpoipcienngybmj.supabase.co/functions/v1/sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (select value from public.app_secrets where name = 'sync')
    ),
    body := '{"schnell":1}'::jsonb,
    timeout_milliseconds := 10000
  );
$job$);
