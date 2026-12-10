<template>
  <div class="page flex flex-col" :class="streamLibraryItem ? 'streaming' : ''">
    <app-book-shelf-toolbar :selected-series="series" class="shrink-0" />
    <section v-if="series.description && series.description.trim()" aria-labelledby="series-description-label" class="shrink-0 px-4 py-3 sm:px-8">
      <h2 id="series-description-label" class="mb-1 text-sm font-semibold text-white/80">{{ $strings.LabelDescription }}</h2>
      <p class="max-h-[25vh] max-w-3xl overflow-y-auto whitespace-pre-wrap break-words pr-2 text-sm leading-relaxed text-white" tabindex="0">{{ series.description }}</p>
    </section>
    <app-lazy-bookshelf ref="bookshelf" page="series-books" :series-id="seriesId" class="min-h-0 flex-1" />
  </div>
</template>

<script>
export default {
  async asyncData({ store, params, redirect, query, app }) {
    const libraryId = params.library
    const libraryData = await store.dispatch('libraries/fetch', libraryId)
    if (!libraryData) {
      return redirect('/oops?message=Library not found')
    }

    const library = libraryData.library
    if (library.mediaType === 'podcast') {
      return redirect(`/library/${libraryId}`)
    }

    const series = await app.$axios.$get(`/api/libraries/${library.id}/series/${params.id}?include=progress,rssfeed`).catch((error) => {
      console.error('Failed', error)
      return false
    })
    if (!series) {
      return redirect('/oops?message=Series not found')
    }

    return {
      series,
      seriesId: params.id
    }
  },
  data() {
    return {}
  },
  computed: {
    streamLibraryItem() {
      return this.$store.state.streamLibraryItem
    }
  },
  methods: {
    seriesUpdated(series) {
      if (series.id !== this.seriesId) return
      const descriptionChanged = series.description !== undefined && series.description !== this.series.description
      this.series = { ...this.series, ...series }
      if (descriptionChanged) this.$nextTick(() => this.$refs.bookshelf?.initSizeData())
    }
  },
  mounted() {
    if (this.$root.socket) {
      this.$root.socket.on('series_updated', this.seriesUpdated)
    }
  },
  beforeDestroy() {
    if (this.$root.socket) {
      this.$root.socket.off('series_updated', this.seriesUpdated)
    }
  }
}
</script>
