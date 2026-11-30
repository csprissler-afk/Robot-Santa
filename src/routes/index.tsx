import { createFileRoute } from "@tanstack/react-router";
import { CommercialSanta } from "@/components/CommercialSanta";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Santa Call — a pretend video call from the North Pole" },
      { name: "description", content: "Children chat with a friendly pretend Santa by voice or keyboard." },
      { property: "og:title", content: "Santa Call" },
      { property: "og:description", content: "Children chat with a friendly pretend Santa by voice or keyboard." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Index,
});

function Index() {
  return <CommercialSanta />;
}
