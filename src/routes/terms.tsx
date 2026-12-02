import { createFileRoute } from "@tanstack/react-router";
import { PolicyPage } from "@/components/PolicyPage";
export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [{ title: "About your experience · Santa Call" }, { name: "robots", content: "noindex" }],
  }),
  component: () => <PolicyPage kind="terms" />,
});
