# The ECU that the guide docs/howto/first-ecu.md adds to the ECU project template (template/): this
# line is appended to the template's CMakeLists.txt. tests/template adds this directory to the
# template's project in the build tree, so that cooler_ecu is built next to the template's
# engine_ecu and dashboard_ecu (bin/), and the test template.first_ecu compares the line below,
# the other files here and the outputs with what the guide shows.
vehicle_sil_add_ecu(cooler_ecu SOURCES cooler/main.cpp INCLUDE_DIRS ${PROJECT_SOURCE_DIR})
