name: Hostinger deploy dev

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  actions: read
  packages: write

concurrency:
  group: hostinger-__SITE_ID__-dev
  cancel-in-progress: false

jobs:
  deploy:
    uses: __PLATFORM_REPOSITORY__/.github/workflows/deploy.yml@main
    with:
      site: __SITE_ID__
      environment: dev
      ref: ${{ github.ref_name }}
      sha: ${{ github.sha }}
    secrets: inherit
