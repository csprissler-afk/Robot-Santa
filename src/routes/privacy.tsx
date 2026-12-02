import { createFileRoute } from "@tanstack/react-router";
import { PolicyPage } from "@/components/PolicyPage";
export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy & parent choices · Santa Call" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: () => <PolicyPage kind="privacy" />,
});
