name: Hostinger deploy production

on:
  push:
    tags:
      - "v*.*.*"
  workflow_dispatch:

permissions:
  contents: read
  actions: read
  packages: write

concurrency:
  group: hostinger-__SITE_ID__-production
  cancel-in-progress: false

jobs:
  deploy:
    uses: __PLATFORM_REPOSITORY__/.github/workflows/deploy.yml@main
    with:
      site: __SITE_ID__
      environment: production
      ref: ${{ github.ref_name }}
      sha: ${{ github.sha }}
    secrets: inherit
