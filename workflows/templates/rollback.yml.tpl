name: Hostinger rollback

on:
  workflow_dispatch:
    inputs:
      target_tag:
        description: Tag SemVer já publicada para a qual voltar
        required: true
        type: string

permissions:
  contents: read

concurrency:
  group: hostinger-__SITE_ID__-production
  cancel-in-progress: false

jobs:
  rollback:
    uses: __PLATFORM_REPOSITORY__/.github/workflows/rollback.yml@main
    with:
      site: __SITE_ID__
      target_tag: ${{ inputs.target_tag }}
    secrets: inherit
