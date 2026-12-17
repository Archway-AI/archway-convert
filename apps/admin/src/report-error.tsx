export function ReportError({ title }: { title: string }) {
  return (
    <>
      <h1>{title}</h1>
      <div role="alert" className="warning">
        Couldn’t connect to the reporting API. Check the connection and refresh this page.
      </div>
    </>
  );
}
