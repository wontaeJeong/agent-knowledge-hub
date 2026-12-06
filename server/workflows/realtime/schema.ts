/** Private projections deliberately omit text. Refuse schema drift that could
 * add an untracked dependency or copy of protected content. */
const schemas: Record<string,string[]> = {
  workflow_shared_rooms:["workspace_id:text","id:text","page_id:text","creator_id:text","revision:integer","data:jsonb","updated_at:timestamp with time zone"],
  workflow_shared_presence:["workspace_id:text","room_id:text","id:uuid","principal_id:text","session_id:text","expires_at:timestamp with time zone","rate_second:bigint","rate_count:integer"],
};
export function assertSharedDraftSchema(columns:{table_name:string;column_name:string;data_type:string}[],code:string) {
  for(const [name,expected] of Object.entries(schemas)){
    const actual=columns.filter(c=>c.table_name===name).map(c=>`${c.column_name}:${c.data_type}`).sort();
    if(actual.length&&JSON.stringify(actual)!==JSON.stringify([...expected].sort()))throw Error(code);
  }
}
