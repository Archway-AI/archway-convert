export function ReportError({ title, error }: { title: string; error?: string | undefined }) {
  return (
    <>
      <h1>{title}</h1>
      <div role="alert" className="warning">
        {error === "store_selection_required"
          ? "Select a store in Archway Console to load this workspace."
          : "Couldn’t connect to the reporting API. Check the connection and refresh this page."}
      </div>
    </>
  );
}
