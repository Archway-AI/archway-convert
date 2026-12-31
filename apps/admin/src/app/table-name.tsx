export function TableName({ name, linked = false }: { name: string; linked?: boolean }) {
  return (
    <span className="table-name" title={name} tabIndex={linked ? undefined : 0}>
      <span>{name}</span>
    </span>
  );
}
