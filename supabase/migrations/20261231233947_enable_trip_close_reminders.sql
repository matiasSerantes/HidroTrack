begin;
update private.trip_close_push_config set enabled=true where id;
commit;
