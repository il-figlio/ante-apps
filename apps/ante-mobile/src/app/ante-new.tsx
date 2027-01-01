import { NotAvailable } from "@/features/workspace/NotAvailable";

// Create an Ante on the desktop. Mobile cannot request it.
export default function NewAnteUnavailable() {
  return <NotAvailable what="Creating an Ante" />;
}
