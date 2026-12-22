# =============================================================================
# Snapmaker Orca's engine compiled to WebAssembly, with a JS API over its own
# presets, model loading and slicing (src/*.cpp). See engine/README.md.
#
#   source <emsdk>/emsdk_env.sh
#   engine/scripts/build-deps.sh                     # once
#   emcmake cmake -S engine -B engine/build/engine -G Ninja -DCMAKE_BUILD_TYPE=Release
#   cmake --build engine/build/engine                # -> orca-engine.js + .wasm
# =============================================================================
cmake_minimum_required(VERSION 3.22)
project(orca_engine LANGUAGES C CXX)

if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure with emcmake (see the header of this file).")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# Which engine to build: Snapmaker Orca (the orcaslicer/ submodule) or upstream
# OrcaSlicer (orcaslicer-upstream/). The same engine/src API builds against
# either; the parts only Snapmaker Orca has (mixed filaments, standard/high
# flow variants) compile only for it, and engineInfo() tells the page.
set(ENGINE_FLAVOR "snapmaker" CACHE STRING "snapmaker or orca")
set_property(CACHE ENGINE_FLAVOR PROPERTY STRINGS snapmaker orca)
if(ENGINE_FLAVOR STREQUAL "snapmaker")
    set(ORCA_DIR "${CMAKE_CURRENT_SOURCE_DIR}/orcaslicer")
    set(ENGINE_HAS_MIXING 1)
    set(ENGINE_HAS_FLOW_VARIANTS 1)
elseif(ENGINE_FLAVOR STREQUAL "orca")
    set(ORCA_DIR "${CMAKE_CURRENT_SOURCE_DIR}/orcaslicer-upstream")
    set(ENGINE_HAS_MIXING 0)
    set(ENGINE_HAS_FLOW_VARIANTS 0)
    add_compile_definitions(ENGINE_UPSTREAM=1)
else()
    message(FATAL_ERROR "ENGINE_FLAVOR must be snapmaker or orca, not ${ENGINE_FLAVOR}")
endif()
# The engine's own name and version, from its version.inc.
file(STRINGS "${ORCA_DIR}/version.inc" _engine_version_line REGEX "set\\((Snapmaker|SoftFever)_VERSION ")
string(REGEX REPLACE ".*\"([^\"]*)\".*" "\\1" ENGINE_VERSION "${_engine_version_line}")
file(STRINGS "${ORCA_DIR}/version.inc" _engine_name_line REGEX "set\\(SLIC3R_APP_NAME ")
string(REGEX REPLACE ".*\"([^\"]*)\".*" "\\1" ENGINE_NAME "${_engine_name_line}")
message(STATUS "Engine: ${ENGINE_NAME} ${ENGINE_VERSION} (${ENGINE_FLAVOR})")
add_compile_definitions(ENGINE_FLAVOR="${ENGINE_FLAVOR}" ENGINE_NAME="${ENGINE_NAME}" ENGINE_VERSION="${ENGINE_VERSION}"
                        ENGINE_HAS_MIXING=${ENGINE_HAS_MIXING} ENGINE_HAS_FLOW_VARIANTS=${ENGINE_HAS_FLOW_VARIANTS})
set(EXTERN_DIR "${CMAKE_CURRENT_SOURCE_DIR}/build/deps" CACHE PATH "Output of engine/scripts/build-deps.sh")
# STEP import via OCCT 7.6 (engine/scripts/build-deps.sh occt). Off by default:
# it adds several MB to the module.
option(ENGINE_WITH_STEP "Real STEP import (needs the occt dep)" OFF)

# Must match engine/scripts/build-deps.sh: every object in the link shares one
# exception model and the shared-memory (pthread) ABI.
add_compile_options(-pthread -fwasm-exceptions)
add_link_options(-pthread -fwasm-exceptions)
# WebAssembly SIMD (128-bit vectors): lets clang vectorise the engine's loops.
# Clang never reorders floating-point maths for this without -ffast-math, so the
# G-code stays the same; only speed changes. Browsers: Chrome/Edge 91, Firefox 89,
# Safari 16.4 (iOS 16.4), Node 16.4. The engine's other needs (threads, wasm
# exceptions) already ask for nearly as much.
add_compile_options(-msimd128)
add_link_options(-msimd128)
# wasm32 has a 32-bit size_t. Orca initialises size_t sentinels from
# numeric_limits<coord_t /* int64 */>::max() (GCode.hpp LayerResult); the value
# truncates to SIZE_MAX, which is still the "no layer" sentinel. Clang makes
# that narrowing a hard error by default; keep it a warning.
add_compile_options($<$<COMPILE_LANGUAGE:CXX>:-Wno-c++11-narrowing>)
# Emscripten's clang rejects `x.template foo` without an argument list in
# Boost.QVM / CGAL headers.
add_compile_options($<$<COMPILE_LANGUAGE:CXX>:-Wno-missing-template-arg-list-after-template-kw>)
# WebAssembly cannot change the FPU rounding mode, which CGAL's interval
# arithmetic (the filter behind every Epick predicate) relies on. Without this,
# NDEBUG builds silently compute unsound intervals, so exact-predicate results
# (VoronoiUtilsCgal, MeshBoolean, CutSurface) can be wrong. CGAL's supported
# fallback widens each bound by one ulp via nextafter().
add_compile_definitions(CGAL_ALWAYS_ROUND_TO_NEAREST=1)
# libigl's parallel_for starts its own std::threads (one per core) instead of
# using TBB. In the browser each needs a free pthread worker; after another
# tool (Simplify) has the TBB workers busy, none is left and the call never
# returns (Subdivide mesh hung). libigl's own switch makes those loops serial.
add_compile_definitions(IGL_PARALLEL_FOR_FORCE_SERIAL=1)

# Engine source patches (engine/patches/*.patch, paths relative to the
# orcaslicer submodule); patches/<flavor>/ holds the ones for one engine only.
# A flavor's patch with the same name as a shared one replaces it there, and
# one that changes no file (only its description) says that engine doesn't need it.
# The submodule itself stays untouched: each patched file
# is copied into the build tree, patched there, and swapped into libslic3r's
# source list. Only bugs the browser build exposes belong here.
set(ENGINE_PATCHED_DIR "${CMAKE_BINARY_DIR}/patched-engine")
set(ENGINE_SOURCE_OVERRIDES "")
file(GLOB _shared_patches "${CMAKE_CURRENT_SOURCE_DIR}/patches/*.patch")
file(GLOB _flavor_patches "${CMAKE_CURRENT_SOURCE_DIR}/patches/${ENGINE_FLAVOR}/*.patch")
set(ENGINE_PATCHES "")
foreach(patch ${_shared_patches})
    get_filename_component(_name ${patch} NAME)
    if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/patches/${ENGINE_FLAVOR}/${_name}")
        list(APPEND ENGINE_PATCHES ${patch})
    endif()
endforeach()
foreach(patch ${_shared_patches} ${_flavor_patches})
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${patch})
endforeach()
foreach(patch ${_flavor_patches})
    file(STRINGS ${patch} _changes REGEX "^\\+\\+\\+ b/")
    if(_changes)
        list(APPEND ENGINE_PATCHES ${patch})
    endif()
endforeach()
foreach(patch ${ENGINE_PATCHES})
    file(STRINGS ${patch} touched REGEX "^\\+\\+\\+ b/")
    foreach(line ${touched})
        string(REGEX REPLACE "^\\+\\+\\+ b/" "" rel "${line}")
        list(APPEND ENGINE_SOURCE_OVERRIDES ${rel})
    endforeach()
endforeach()
list(REMOVE_DUPLICATES ENGINE_SOURCE_OVERRIDES)
# Patch fresh originals in a staging dir, then copy the results over only where
# they changed, so a re-configure does not touch the patched files' timestamps
# and rebuild everything that includes them.
set(ENGINE_PATCH_STAGE "${CMAKE_BINARY_DIR}/patched-engine-stage")
file(REMOVE_RECURSE "${ENGINE_PATCH_STAGE}")
foreach(rel ${ENGINE_SOURCE_OVERRIDES})
    configure_file("${ORCA_DIR}/${rel}" "${ENGINE_PATCH_STAGE}/${rel}" COPYONLY)
endforeach()
foreach(patch ${ENGINE_PATCHES})
    execute_process(COMMAND patch -p1 --forward --silent -d "${ENGINE_PATCH_STAGE}" -i "${patch}"
                    RESULT_VARIABLE rc)
    if(NOT rc EQUAL 0)
        message(FATAL_ERROR "Engine patch failed to apply: ${patch}")
    endif()
endforeach()
foreach(rel ${ENGINE_SOURCE_OVERRIDES})
    configure_file("${ENGINE_PATCH_STAGE}/${rel}" "${ENGINE_PATCHED_DIR}/${rel}" COPYONLY)
endforeach()

include(cmake/libslic3r.cmake)

# Colour mixing: Snapmaker Orca's mixed filaments, or OrcaSlicer 2.5's (mixed_api.cpp has both).
add_executable(orca-engine src/mixed_api.cpp src/presets_api.cpp src/model_api.cpp src/slice_api.cpp src/tools_api.cpp src/paint_api.cpp src/calib_api.cpp src/history_api.cpp src/measure_api.cpp src/layers_api.cpp src/brim_api.cpp src/simplify_api.cpp src/object_api.cpp src/volume_api.cpp src/wipe_tower_api.cpp src/boolean_api.cpp src/text_api.cpp src/svg_api.cpp src/surface_api.cpp src/plate_api.cpp src/flush_api.cpp src/fingerprint_api.cpp src/memory.cpp)
# mimalloc.h, for the allocator settings in src/memory.cpp.
target_include_directories(orca-engine PRIVATE "${EMSCRIPTEN_ROOT_PATH}/system/lib/mimalloc/include")
target_link_libraries(orca-engine PRIVATE libslic3r embind)
set_target_properties(orca-engine PROPERTIES SUFFIX ".js")
target_link_options(orca-engine PRIVATE
    -sMODULARIZE=1
    -sEXPORT_NAME=createOrcaEngine
    -sENVIRONMENT=web,worker,node
    -sEXPORTED_RUNTIME_METHODS=FS
    -sALLOW_MEMORY_GROWTH=1
    -sINITIAL_MEMORY=256MB
    -sMAXIMUM_MEMORY=4GB
    -sSTACK_SIZE=8MB
    # Slicing runs on TBB's worker threads, one per core (as desktop), plus the
    # slice's cancel watcher. Start them with the engine: a pthread created later
    # only starts once the engine thread goes idle, which a slice never does.
    -sPTHREAD_POOL_SIZE=navigator.hardwareConcurrency+1
    # Emscripten's default malloc takes one lock for every thread, which leaves
    # the threads queueing for memory instead of slicing.
    -sMALLOC=mimalloc
    # new and delete send big blocks past mimalloc (src/memory.cpp).
    "SHELL:-Wl,--wrap=_Znwm -Wl,--wrap=_Znam -Wl,--wrap=_ZdlPv -Wl,--wrap=_ZdaPv -Wl,--wrap=_ZdlPvm -Wl,--wrap=_ZdaPvm"
)
# Upstream OrcaSlicer's flushing volumes come from measured colour pairs in
# resources/flush (FlushVolPredictor reads them from resources_dir(), "" here).
if(ENGINE_FLAVOR STREQUAL "orca")
    target_link_options(orca-engine PRIVATE "SHELL:--embed-file ${ORCA_DIR}/resources/flush@/flush")
endif()
option(ENGINE_WASM_DEBUG "Runtime assertions + symbolised stacks" OFF)
if(ENGINE_WASM_DEBUG)
    target_link_options(orca-engine PRIVATE -sASSERTIONS=2 --profiling-funcs -sSAFE_HEAP=1 -sSTACK_OVERFLOW_CHECK=2)
endif()
