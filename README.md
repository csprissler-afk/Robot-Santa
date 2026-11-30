# Santa Call — commercial development

This is the existing Project Revival Voyage application, extended on the commercial development branch. The published Lovable app is preserved. Start with [development instructions](docs/commercial-development.md), [secure service setup](docs/external-service-setup.md), [cost report](docs/cost-report.md), and [roadmap](roadmap.md).

For a local demo, run `npm run dev:api` in one terminal, then `npm run build` and `npm run preview:local` in another. Open `http://localhost:8080`. Mock mode makes no payments, paid generations or external email deliveries.

## Original Lovable project instructions

This project was built with [Lovable](https://lovable.dev).

## Build with Lovable

Open your project in the [Lovable editor](https://lovable.dev) and keep building.

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: connect the project to GitHub and every change made in Lovable is committed straight to your repository.
- **Full ownership**: this code is yours. Push to your repository and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```

## Built with

- TanStack Start
- TypeScript
- React
- Tailwind CSS
