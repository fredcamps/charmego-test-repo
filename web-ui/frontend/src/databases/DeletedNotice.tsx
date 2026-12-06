import { Link } from "react-router-dom";

export function DeletedNotice() {
  return (
    <div>
      <p>This database was deleted</p>
      <Link to="/databases">Back to databases</Link>
    </div>
  );
}
