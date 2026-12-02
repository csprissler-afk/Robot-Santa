import { createFileRoute } from "@tanstack/react-router";
import { PolicyPage } from "@/components/PolicyPage";
export const Route = createFileRoute("/refunds")({
  head: () => ({
    meta: [{ title: "Recovery & refunds · Santa Call" }, { name: "robots", content: "noindex" }],
  }),
  component: () => <PolicyPage kind="refunds" />,
});
