// Minimal stand-in for the real UVM macros (fixture only).
`ifndef UVM_MACROS_SVH
`define UVM_MACROS_SVH
`define uvm_component_utils(T) \
  typedef uvm_component_registry #(T) type_id; \
  static function type_id get_type(); return type_id::get(); endfunction
`define uvm_object_utils(T) \
  typedef uvm_object_registry #(T) type_id; \
  static function type_id get_type(); return type_id::get(); endfunction
`define uvm_info(ID, MSG, VERB) $display("%s: %s", ID, MSG);
`endif
