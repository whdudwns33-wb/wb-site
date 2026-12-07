-- 수동 승인과 자동 승인 모두 큐 상태 변경과 같은 SQL 안에서 전송 값을 고정한다.
CREATE VIEW IF NOT EXISTS crm_hs_approval_values AS
SELECT q.id, json_object(
  'at', q.updated_at,
  'lead', json_object(
    'id', q.lead_id, 'name', lead.data ->> '$.name', 'phone', lead.data ->> '$.phone',
    'email', lead.data ->> '$.email', 'channel', lead.data ->> '$.channel',
    'child', json_object('name', lead.data ->> '$.child.name', 'birth', lead.data ->> '$.child.birth',
                         'grade', lead.data ->> '$.child.grade'),
    'inspection', lead.data -> '$.inspection', 'consultedAt', lead.data ->> '$.consultedAt',
    'retestDue', lead.data ->> '$.retestDue', 'academyStatus', lead.data ->> '$.academyStatus',
    'pipeline', lead.data ->> '$.pipeline', 'stage', lead.data ->> '$.stage',
    'status', lead.data ->> '$.status', 'outcome', json_object('reason', lead.data ->> '$.outcome.reason'),
    'hubspot', json_object('nameParts', lead.data -> '$.hubspot.nameParts',
                           'phoneSource', lead.data ->> '$.hubspot.phoneSource')
  ),
  'extra', json_object(
    'creditBalance', (SELECT TOTAL(data ->> '$.amount') FROM crm_documents
      WHERE collection='credits' AND deleted=0 AND data ->> '$.leadId'=q.lead_id),
    'referrerContactId', COALESCE(referrer.contact_id,''),
    'partnerName', CASE WHEN lead.data ->> '$.partnerId'<>'' OR lead.data ->> '$.channel'='파트너'
        OR lead.data ->> '$.hubspot.contactId'<>'' THEN COALESCE(partner.data ->> '$.name','') END
  ),
  'activity', json_remove(activity.data,'$.hubspot'),
  'byName', CASE WHEN COALESCE(activity.data ->> '$.by','') IN ('','admin') THEN '원장'
    WHEN activity.data ->> '$.by'='hubspot' THEN 'HubSpot' ELSE COALESCE(staff.name,'직원') END
) AS snapshot
FROM crm_sync_queue q
JOIN crm_documents lead ON lead.collection='leads' AND lead.id=q.lead_id AND lead.deleted=0
LEFT JOIN crm_hs_links referrer ON referrer.lead_id=lead.data ->> '$.referrerLeadId'
LEFT JOIN crm_documents partner ON partner.collection='partners' AND partner.id=lead.data ->> '$.partnerId' AND partner.deleted=0
LEFT JOIN crm_documents activity ON q.kind='note' AND activity.collection='activities'
  AND activity.id=q.payload ->> '$.activityId' AND activity.deleted=0
LEFT JOIN crm_staff staff ON staff.id=activity.data ->> '$.by';

CREATE TRIGGER IF NOT EXISTS crm_hs_approval_on_insert
AFTER INSERT ON crm_sync_queue
WHEN NEW.status='approved'
BEGIN
  UPDATE crm_sync_queue SET payload=json_set(payload,'$._approval',
    json((SELECT snapshot FROM crm_hs_approval_values WHERE id=NEW.id))) WHERE id=NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS crm_hs_approval_on_update
AFTER UPDATE OF status,payload ON crm_sync_queue
WHEN NEW.status='approved' AND json_type(NEW.payload,'$._approval') IS NULL
BEGIN
  UPDATE crm_sync_queue SET payload=json_set(payload,'$._approval',
    json((SELECT snapshot FROM crm_hs_approval_values WHERE id=NEW.id))) WHERE id=NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS crm_hs_approval_on_close
AFTER UPDATE OF status ON crm_sync_queue
WHEN NEW.status IN ('done','rejected') AND json_type(NEW.payload,'$._approval') IS NOT NULL
BEGIN
  UPDATE crm_sync_queue SET payload=json_remove(payload,'$._approval') WHERE id=NEW.id;
END;
