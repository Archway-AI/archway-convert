import { sample } from "../../sample";
import { LandingPage } from "./landing-page";

export default function Landing() {
  return (
    <>
      <h1>Landing pages</h1>
      <p className="muted">Shoppable collections and offer assignments</p>
      {sample.landingPages.map((p) => (
        <LandingPage
          key={p.key}
          page={p}
          experiments={sample.experiments}
          domain={sample.host.shopDomain ?? "example.com"}
        />
      ))}
    </>
  );
}
