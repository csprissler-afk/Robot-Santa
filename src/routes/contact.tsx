import { createFileRoute } from "@tanstack/react-router";
import { PolicyPage } from "@/components/PolicyPage";
export const Route = createFileRoute("/contact")({
  head: () => ({
    meta: [{ title: "Parent support · Santa Call" }, { name: "robots", content: "noindex" }],
  }),
  component: () => <PolicyPage kind="contact" />,
});
