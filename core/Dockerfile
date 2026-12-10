# Linux GCC build and test of the portable core. Build context is the repository root:
#   docker build -f core/Dockerfile --target test .
FROM gcc:14 AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake ninja-build ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY core core

# Configure, build (warnings are errors) and run every test; the image build fails if any fails.
FROM base AS test
RUN cmake -S core -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug \
    && cmake --build build \
    && ctest --test-dir build --output-on-failure
