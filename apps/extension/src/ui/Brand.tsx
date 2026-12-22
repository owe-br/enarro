import lightMark from "@enarro/ui/assets/mark-light.svg?url&no-inline";
import darkMark from "@enarro/ui/assets/mark-dark.svg?url&no-inline";

/** The product mark, one image per theme: the page's theme (not only the system's) picks which shows. */
export function Mark({ size = 28 }: { size?: number }) {
  return (
    <>
      <img className="theme-light-only" src={lightMark} width={size} height={size} alt="" />
      <img className="theme-dark-only" src={darkMark} width={size} height={size} alt="" />
    </>
  );
}

export function Brand() {
  return (
    <span className="wordmark">
      <Mark />
      Enarro
    </span>
  );
}
