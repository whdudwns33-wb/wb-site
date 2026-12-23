-- 2026-12-25부터 적용. 이후 날짜는 2027년 우주항공청 월력요항을 따르고 일요일은 제외한다.
-- https://www.kasa.go.kr/bbs/BBSMSTR_000000000018/view.do?nttId=B000000003234Li6nD2
INSERT OR IGNORE INTO task_academy_closures(day,closed,updated_at,updated_by) VALUES
  ('2026-12-25',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-01-01',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-02-06',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-02-08',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-02-09',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-03-01',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-05-01',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-05-03',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-05-05',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-05-13',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-07-17',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-07-19',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-08-16',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-09-14',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-09-15',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-09-16',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-10-04',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-10-09',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-10-11',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-12-25',1,unixepoch()*1000,'public-holiday-calendar'),
  ('2027-12-27',1,unixepoch()*1000,'public-holiday-calendar');
