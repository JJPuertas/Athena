import { version } from "../../package.json";
import athenaMarkUrl from "../assets/athena-mark.png";

export function AthenaTitleBrand() {
  return (
    <div className="titleBrand">
      <span className="titleMark" aria-hidden="true"><img src={athenaMarkUrl} alt="" /></span>
      <strong>ATHENA</strong>
      <span className="titleVersion">v{version}</span>
    </div>
  );
}

export function AthenaMark({ small = false }: { small?: boolean }) {
  return (
    <span className={small ? "athenaMark small" : "athenaMark"} aria-hidden="true">
      <img src={athenaMarkUrl} alt="" />
    </span>
  );
}
